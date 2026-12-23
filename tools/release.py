#!/usr/bin/env python3
"""Проверка и локальная сборка выпуска Sponsr для CrossPoint. Ничего не публикует.

  python3 tools/release.py check [--tag vX.Y.Z]
  python3 tools/release.py build [--tag vX.Y.Z] [--out dist]
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
import zipfile
from pathlib import Path
from urllib.parse import unquote


ROOT = Path(__file__).resolve().parent.parent
SERVICE = "sponsr-crosspoint"
REPO_URL = "https://github.com/demshin/sponsr.crosspoint-plugin"
DEPLOY_URL = "https://deploy.workers.cloudflare.com/?url="
# The Deploy button clones only this folder, so it must run on its own.
WORKER_DIR = "worker"
# plugin.js builds these help links at run time; the README must keep the anchors.
HELP_ANCHORS = ("setup", "key", "key-recovery", "sess", "deploy", "d1", "manual-worker", "connect", "use", "pages", "update")
PAGES_ASSET = "sponsr-pages"
REPO_LINK = re.compile(re.escape(REPO_URL) + r"/(?:tree|blob)/([^/#\s)\"'`>]+)([^#\s)\"'`>]*)(?:#([^\s)\"'`>]+))?")
DEPLOY_LINK = re.compile(re.escape(DEPLOY_URL) + r"[^)\s\"'`>]*")
MARKDOWN_LINK = re.compile(r"\]\(([^)\s]+)")
FENCE = re.compile(r"^(```|~~~).*?^\1", re.M | re.S)
# Pinned so that local and CI bundles are byte-identical; bump deliberately.
ESBUILD_VERSION = "0.25.5"
WORKER_ASSET = "sponsr-worker.js"
# Left unquoted on purpose: pasted unchanged, the shell rejects it before Wrangler runs.
WORKER_NAME_PLACEHOLDER = "<имя-worker>"
CHECKSUMS = "SHA256SUMS"
NOTES = "release-notes.md"
MANIFEST_LIMIT = 8 * 1024
# Plugin Hub only publishes UTF-8 details declared next to the manifest.
DETAILS_FILE = "DETAILS.md"
DETAILS_LIMIT = 16 * 1024  # MAX_DETAILS_SOURCE_BYTES in Plugin Hub's tools/build_catalog.py
# A fixed timestamp keeps archives byte-identical between builds.
ZIP_DATE = (1980, 1, 1, 0, 0, 0)
SEMVER = r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
STABLE_VERSION = re.compile("^" + SEMVER + "$")
STABLE_TAG = re.compile("^v" + SEMVER + "$")
PLUGIN_NAME = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
# Reader-only files may contain the bridge key, paths or reading history.
FORBIDDEN_NAMES = {"config.json", "events.jsonl"}
REQUIRED_SECRETS = {"BRIDGE_TOKEN", "SPONSR_SESSION"}
PLACEHOLDER = re.compile(r'^"?example-[A-Za-z0-9-]*"?$')
# The paired plugin needs every one of these; history is what the D1 binding is for.
REQUIRED_CAPABILITIES = ("catalog", "bundle", "epub", "images", "history")
DB_BINDING = "DB"
# Without database_id every account provisions its own database (Deploy button and Wrangler);
# history.js creates the tables, so migrations would be a second source of schema.
DB_KEYS = {"binding"}
# Diff headers that carry no content; anything else outside a hunk is a real change.
DIFF_HEADERS = ("diff --git ", "index ", "--- ", "+++ ", "old mode ", "new mode ")
PAGES_SOURCES = ("pages/public",)
# Runs the Worker as a bridge without the DB binding: GET / must still answer, while
# an authorised /lists must refuse instead of treating every post as new. fetch is
# stubbed so the probe never reaches Sponsr; the key and session are dummies.
PROBE = """
import { pathToFileURL } from 'node:url';
globalThis.fetch = async () => { throw new Error('network is disabled in the release probe'); };
const { default: worker } = await import(pathToFileURL(process.env.SPONSR_PROBE_MODULE).href);
const context = { waitUntil() {}, passThroughOnException() {} };
const env = { BRIDGE_TOKEN: 'release-probe-key', SPONSR_SESSION: 'release-probe-session' };
async function call(path) {
  const headers = path === '/' ? {} : { Authorization: 'Bearer ' + env.BRIDGE_TOKEN };
  const response = await worker.fetch(new Request('https://bridge.invalid' + path, { headers }), env, context);
  return { status: response.status, body: await response.text() };
}
process.stdout.write(JSON.stringify({ root: await call('/'), lists: await call('/lists') }));
"""


class ReleaseError(Exception):
    pass


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ReleaseError(f"Не удалось прочитать {path}: {error}") from None


def version_key(version):
    return tuple(int(part) for part in version.split("."))


def find_plugin_dir(root):
    folders = sorted(p for p in Path(root).iterdir() if p.is_dir() and p.name.endswith(".crosspoint-plugin"))
    if len(folders) != 1:
        raise ReleaseError("Plugin Hub требует ровно одну папку *.crosspoint-plugin в корне репозитория.")
    return folders[0]


def check_member(name):
    if not isinstance(name, str) or not name or "\\" in name or name.startswith("/"):
        raise ReleaseError(f"Недопустимый путь в manifest.files: {name!r}")
    parts = name.split("/")
    if any(part in ("", ".", "..") or part.startswith(".") for part in parts):
        raise ReleaseError(f"Недопустимый путь в manifest.files: {name!r}")
    if parts[-1].lower() in FORBIDDEN_NAMES:
        raise ReleaseError(f"{name} хранит настройки ридера и не должен попадать в выпуск.")


def check_plugin(root):
    plugin = find_plugin_dir(root)
    manifest_path = plugin / "manifest.json"
    if not manifest_path.is_file():
        raise ReleaseError(f"Нет {manifest_path}.")
    if manifest_path.stat().st_size > MANIFEST_LIMIT:
        raise ReleaseError("manifest.json больше 8 КиБ.")
    manifest = read_json(manifest_path)
    if not isinstance(manifest, dict):
        raise ReleaseError("manifest.json должен быть объектом.")
    for field in ("name", "title", "description", "version", "author"):
        if not isinstance(manifest.get(field), str) or not manifest[field].strip():
            raise ReleaseError(f"В manifest.json нет поля {field}.")
    name, version = manifest["name"], manifest["version"]
    if not PLUGIN_NAME.match(name) or plugin.name != name + ".crosspoint-plugin":
        raise ReleaseError(f"Папка {plugin.name} не совпадает с manifest.name {name!r}.")
    if not STABLE_VERSION.match(version):
        raise ReleaseError(f"Версия {version!r} не в формате MAJOR.MINOR.PATCH.")

    compatibility = manifest.get("compatibility")
    if not isinstance(compatibility, dict):
        raise ReleaseError("В manifest.json нет compatibility.")
    family = compatibility.get("firmware_family")
    if not isinstance(family, list) or not family or not all(isinstance(item, str) and item for item in family):
        raise ReleaseError("compatibility.firmware_family должен быть непустым списком строк.")
    api_min = compatibility.get("plugin_api_min")
    if isinstance(api_min, bool) or not isinstance(api_min, int) or api_min < 1:
        raise ReleaseError("compatibility.plugin_api_min должен быть целым числом от 1.")
    requires = compatibility.get("requires", [])
    if not isinstance(requires, list) or not all(isinstance(item, str) and item for item in requires):
        raise ReleaseError("compatibility.requires должен быть списком строк.")

    files = manifest.get("files")
    if not isinstance(files, list) or not files:
        raise ReleaseError("manifest.files должен быть непустым списком.")
    for member in files:
        check_member(member)
    if len(set(files)) != len(files):
        raise ReleaseError("В manifest.files есть повторы.")
    if "manifest.json" not in files:
        raise ReleaseError("manifest.files должен включать manifest.json.")
    if "device.json" not in files and "plugin.js" not in files:
        raise ReleaseError("manifest.files должен включать device.json или plugin.js.")
    if DETAILS_FILE not in files:
        raise ReleaseError(f"manifest.files должен включать {DETAILS_FILE} для карточки Plugin Hub.")
    for member in files:
        path = plugin / member
        if path.is_symlink() or not path.is_file():
            raise ReleaseError(f"Файл {member} из manifest.files отсутствует или не обычный файл.")
    details = plugin / DETAILS_FILE
    if details.stat().st_size > DETAILS_LIMIT:
        raise ReleaseError(f"{DETAILS_FILE} больше 16 КиБ.")
    try:
        details_text = details.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        raise ReleaseError(f"Не удалось прочитать {DETAILS_FILE}: {error}") from None
    if not details_text.strip():
        raise ReleaseError(f"{DETAILS_FILE} должен содержать описание плагина.")
    if "device.json" in files:
        device = read_json(plugin / "device.json")
        device_version = device.get("version") if isinstance(device, dict) else None
        if device_version != version:
            raise ReleaseError(f"Версия device.json {device_version!r} не совпадает с manifest.json {version}.")
    if "plugin.js" in files:
        try:
            script = (plugin / "plugin.js").read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as error:
            raise ReleaseError(f"Не удалось прочитать plugin.js: {error}") from None
        # The wizard uses this literal for its guide tag and Deploy branch.
        declarations = re.findall(r"""^[ \t]*const\s+PLUGIN_VERSION\s*=\s*(['"])([^'"\n]+)\1\s*;""", script, re.M)
        if len(declarations) != 1:
            raise ReleaseError("В plugin.js нужна одна константа PLUGIN_VERSION со строковым литералом.")
        _, script_version = declarations[0]
        if script_version != version:
            raise ReleaseError(f"PLUGIN_VERSION в plugin.js {script_version!r} не совпадает с manifest.json {version}.")
    return {"dir": plugin, "name": name, "version": version, "files": files}


def check_tag(tag, version):
    if not STABLE_TAG.match(tag or ""):
        raise ReleaseError(f"Тег {tag!r} не стабильный vMAJOR.MINOR.PATCH.")
    if tag[1:] != version:
        raise ReleaseError(f"Тег {tag} не совпадает с версией манифестов {version}.")


def check_deploy_config(root):
    package = read_json(Path(root) / "worker/package.json")
    cloudflare = package.get("cloudflare") if isinstance(package, dict) else None
    bindings = cloudflare.get("bindings") if isinstance(cloudflare, dict) else None
    example = Path(root) / "worker/.dev.vars.example"
    try:
        lines = example.read_text(encoding="utf-8").splitlines()
    except OSError:
        raise ReleaseError("Нет worker/.dev.vars.example для кнопки Deploy to Cloudflare.") from None
    names = {}
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        if not separator:
            raise ReleaseError(f"Строка worker/.dev.vars.example без '=': {key.strip()!r}")
        names[key.strip()] = value.strip()
    missing = REQUIRED_SECRETS - set(names)
    if missing:
        raise ReleaseError(f"В worker/.dev.vars.example нет {', '.join(sorted(missing))}.")
    for key, value in names.items():
        if not PLACEHOLDER.match(value):
            raise ReleaseError(f"У {key} в worker/.dev.vars.example должно быть фиктивное значение example-….")
    for key in [*names, DB_BINDING]:
        binding = bindings.get(key) if isinstance(bindings, dict) else None
        description = binding.get("description") if isinstance(binding, dict) else None
        if not isinstance(description, str) or not description.strip():
            raise ReleaseError(f"Нет описания cloudflare.bindings.{key} в worker/package.json.")
    worker_main(root)
    return sorted(names)


def read_wrangler(root):
    path = Path(root) / "worker/wrangler.toml"
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ReleaseError(f"Не удалось прочитать {path}: {error}") from None


def check_wrangler(config):
    # The API identifier also names the original installation. Never deploy there by default.
    name = config.get("name")
    if not isinstance(name, str) or not name.strip() or name == SERVICE:
        raise ReleaseError("Задай отдельное имя Worker для новой установки в worker/wrangler.toml.")
    # A pinned account would send every reader's deploy to the author's account.
    if "account_id" in config:
        raise ReleaseError("В worker/wrangler.toml не должно быть account_id.")
    main = config.get("main")
    if not isinstance(main, str) or not main or main.startswith("/") or "\\" in main or ".." in main.split("/"):
        raise ReleaseError("main в worker/wrangler.toml должен указывать на модуль внутри worker/.")
    # Wrangler refuses to deploy a Worker without a compatibility date.
    date = config.get("compatibility_date")
    if not isinstance(date, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        raise ReleaseError('В worker/wrangler.toml нужна compatibility_date строкой "ГГГГ-ММ-ДД".')
    databases = config.get("d1_databases")
    if not isinstance(databases, list) or len(databases) != 1 or not isinstance(databases[0], dict):
        raise ReleaseError(f"В worker/wrangler.toml нужна ровно одна база [[d1_databases]] с binding = {DB_BINDING!r}.")
    database = databases[0]
    if database.get("binding") != DB_BINDING:
        raise ReleaseError(f"База D1 в worker/wrangler.toml должна быть привязана как {DB_BINDING!r}.")
    extra = sorted(set(database) - DB_KEYS)
    if extra:
        raise ReleaseError(
            f"У привязки {DB_BINDING} в worker/wrangler.toml лишние ключи {', '.join(extra)}: "
            "база создаётся в аккаунте читателя, таблицы создаёт мост."
        )


def worker_main(root):
    config = read_wrangler(root)
    check_wrangler(config)
    path = Path(root) / WORKER_DIR / config["main"]
    if path.is_symlink() or not path.is_file():
        raise ReleaseError(f"Нет модуля {config['main']} из main в worker/wrangler.toml.")
    return config["main"]


def skip_local_files(folder, names):
    # Secrets and caches stay out of git, so they stay out of the copy as well.
    return {
        name for name in names
        if name == ".wrangler" or name.startswith(".env")
        or (name.startswith(".dev.vars") and name != ".dev.vars.example")
    }


def probe_standalone(root, probe):
    """Probe the Worker from a copy of worker/ alone, as the Deploy button sees it."""
    main = worker_main(root)
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / WORKER_DIR
        shutil.copytree(Path(root) / WORKER_DIR, copy, symlinks=True, ignore=skip_local_files)
        try:
            return probe(copy / main)
        except ReleaseError as error:
            raise ReleaseError(
                f"Копия одного каталога worker/ не запускается, а кнопка Deploy клонирует только его. {error}"
            ) from None


def readme_anchors(text):
    anchors = set(re.findall(r'<a\s+id="([^"]+)"', text))
    # GitHub heading ids: lower case, punctuation dropped, spaces turned into hyphens.
    for heading in re.findall(r"^#{1,6}\s+(.+?)\s*$", text, re.M):
        anchors.add(re.sub(r"[^\w\- ]", "", heading.lower()).replace(" ", "-"))
    return anchors


def check_links(root, name, text, version, anchors, local):
    """local: the file is read inside the repository; otherwise it travels alone in an archive."""
    text = FENCE.sub("", text)
    # Cloudflare resolves the worker subdirectory on a branch but rejected the same commit by tag.
    deploy = f"{DEPLOY_URL}{REPO_URL}/tree/release-{version}/{WORKER_DIR}"
    buttons = DEPLOY_LINK.findall(text)
    if name.endswith(".js"):
        # The UI tests check URLs assembled at run time.
        buttons = [url for url in buttons if url != DEPLOY_URL and "${" not in url]
    if (local and buttons != [deploy]) or any(url != deploy for url in buttons):
        raise ReleaseError(f"Кнопка Deploy в {name} должна вести на {deploy}.")

    for ref, path, fragment in REPO_LINK.findall(text):
        guide = path.lstrip("/") or "README.md"
        guide_fragment = fragment and guide in anchors
        if (guide_fragment or re.match(r"v?\d", ref)) and ref != f"v{version}":
            raise ReleaseError(f"{name} ссылается на {ref}, а выпуск v{version}.")
        if guide_fragment and unquote(fragment) not in anchors[guide]:
            raise ReleaseError(f"{name} ссылается на #{fragment}, а в {guide} нет такого якоря.")
    if not name.endswith(".md"):
        return
    for target in MARKDOWN_LINK.findall(text):
        if re.match(r"[a-z][a-z0-9+.-]*:", target, re.I):
            continue
        if not local:
            raise ReleaseError(f"Ссылка {target} в {name} не откроется из архива. Нужен полный адрес.")
        path, _, fragment = target.partition("#")
        if not path and unquote(fragment) not in anchors[name]:
            raise ReleaseError(f"В {name} нет якоря #{fragment}.")
        if path and not (Path(root) / unquote(path)).exists():
            raise ReleaseError(f"{name} ссылается на отсутствующий файл {path}.")


def check_docs(root, plugin):
    root = Path(root)
    version = plugin["version"]
    anchors, texts = {}, []
    for guide in ("README.md", "README.ru.md"):
        try:
            readme = (root / guide).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as error:
            raise ReleaseError(f"Не удалось прочитать {guide}: {error}") from None
        anchors[guide] = readme_anchors(FENCE.sub("", readme))
        missing = [f"#{anchor}" for anchor in HELP_ANCHORS if anchor not in anchors[guide]]
        if missing:
            raise ReleaseError(f"В {guide} нет якорей {', '.join(missing)} для справки плагина.")
        texts.append((guide, readme, True))
    for member in plugin["files"]:
        try:
            texts.append((f"{plugin['dir'].name}/{member}", (plugin["dir"] / member).read_text(encoding="utf-8"), False))
        except UnicodeDecodeError:
            continue
    assets = re.compile(rf"(?:{re.escape(plugin['dir'].name)}|{PAGES_ASSET})-(\d+\.\d+\.\d+)\.zip")
    for name, text, local in texts:
        check_links(root, name, text, version, anchors, local)
        stale = sorted(set(assets.findall(text)) - {version})
        if stale:
            raise ReleaseError(f"{name} называет архивы версии {', '.join(stale)}, а выпуск {version}.")


def probe_service(module):
    env = dict(os.environ, SPONSR_PROBE_MODULE=str(module))
    try:
        result = subprocess.run(
            ["node", "--input-type=module", "-e", PROBE],
            env=env, capture_output=True, text=True, encoding="utf-8", timeout=60,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ReleaseError(f"Не удалось запустить Node.js для GET /: {error}") from None
    if result.returncode:
        raise ReleaseError(
            f"GET / из {Path(module).name} завершился ошибкой. "
            f"Для исходников сначала выполни npm --prefix worker ci.\n{result.stderr.strip()[-2000:]}"
        )
    try:
        reply = json.loads(result.stdout)
        for key in ("root", "lists"):
            if not isinstance(reply[key]["status"], int) or not isinstance(reply[key]["body"], str):
                raise TypeError
        return reply
    except (ValueError, KeyError, TypeError):
        raise ReleaseError("Проверка Worker вернула неожиданный вывод Node.js.") from None


def check_service(status, body, version):
    if status != 200:
        raise ReleaseError(f"Worker GET / вернул HTTP {status}.")
    try:
        data = json.loads(body)
    except ValueError:
        raise ReleaseError("Worker GET / вернул не JSON.") from None
    if not isinstance(data, dict) or data.get("service") != SERVICE:
        raise ReleaseError(f"Worker GET / не сообщает service {SERVICE!r}.")
    if "version" not in data:
        raise ReleaseError("Worker GET / не сообщает version. Добавь её в worker/index.js.")
    if data["version"] != version:
        raise ReleaseError(f"Worker GET / сообщает version {data['version']!r}, в манифестах {version}.")
    capabilities = data.get("capabilities")
    if (
        not isinstance(capabilities, list) or not capabilities
        or not all(isinstance(item, str) and item for item in capabilities)
        or len(set(capabilities)) != len(capabilities)
    ):
        raise ReleaseError("Worker GET / должен сообщать capabilities списком уникальных строк.")
    missing = [item for item in REQUIRED_CAPABILITIES if item not in capabilities]
    if missing:
        raise ReleaseError(f"Worker GET / не сообщает capabilities {', '.join(missing)}, нужные плагину {version}.")
    return capabilities


def check_history_gate(status, body):
    try:
        code = json.loads(body).get("code")
    except (ValueError, AttributeError):
        code = None
    if status != 503 or code != "HISTORY_UNAVAILABLE":
        raise ReleaseError(
            f"Без привязки {DB_BINDING} Worker должен отвечать на /lists HTTP 503 HISTORY_UNAVAILABLE, "
            f"а вернул HTTP {status} {code or ''}".rstrip() + "."
        )


def check_bridge(reply, version):
    capabilities = check_service(reply["root"]["status"], reply["root"]["body"], version)
    check_history_gate(reply["lists"]["status"], reply["lists"]["body"])
    return capabilities


def worker_name(root):
    config = read_wrangler(root)
    check_wrangler(config)
    return config["name"]


def write_zip(path, entries):
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in entries:
            info = zipfile.ZipInfo(name, ZIP_DATE)
            info.create_system = 3
            if data is None:
                info.external_attr = (0o40755 << 16) | 0x10
                archive.writestr(info, b"")
            else:
                info.external_attr = 0o100644 << 16
                info.compress_type = zipfile.ZIP_DEFLATED
                archive.writestr(info, data, compresslevel=9)


def build_plugin_zip(plugin, out):
    # The archive is unpacked into /.crosspoint/plugins/, so its root is the plugin name.
    path = Path(out) / f"{plugin['dir'].name}-{plugin['version']}.zip"
    entries = [(plugin["name"] + "/", None)]
    entries += [(f"{plugin['name']}/{member}", (plugin["dir"] / member).read_bytes()) for member in plugin["files"]]
    write_zip(path, entries)
    return path


def build_pages_zip(root, version, out):
    public = Path(root) / "pages/public"
    if not (public / "_worker.js").is_file():
        raise ReleaseError("Нет pages/public/_worker.js.")
    entries = []
    for path in sorted(public.rglob("*")):
        relative = path.relative_to(public).as_posix()
        if any(part.startswith(".") for part in relative.split("/")):
            raise ReleaseError(f"Скрытый файл в pages/public: {relative}. Убери его из выпуска.")
        if path.is_symlink():
            raise ReleaseError(f"Ссылка в pages/public: {relative}.")
        if path.is_file():
            entries.append((relative, path.read_bytes()))
    archive = Path(out) / f"{PAGES_ASSET}-{version}.zip"
    write_zip(archive, entries)
    return archive


def bundle_worker(root, outfile):
    command = [
        "npx", "--yes", f"esbuild@{ESBUILD_VERSION}", f"{WORKER_DIR}/{worker_main(root)}",
        "--bundle", "--format=esm", "--platform=browser", f"--outfile={outfile}",
    ]
    try:
        result = subprocess.run(command, cwd=root)
    except OSError as error:
        raise ReleaseError(f"Не удалось запустить npx: {error}") from None
    if result.returncode:
        raise ReleaseError("esbuild не собрал Worker.")


def probe_bundle(bundle, probe):
    # Node only treats a standalone file as an ES module by its .mjs suffix.
    with tempfile.TemporaryDirectory() as folder:
        copy = Path(folder) / "sponsr-worker.mjs"
        shutil.copyfile(bundle, copy)
        return probe(copy)


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def write_checksums(out, assets):
    lines = [f"{sha256(path)}  {path.name}\n" for path in sorted(assets, key=lambda p: p.name)]
    path = Path(out) / CHECKSUMS
    path.write_text("".join(lines), encoding="utf-8")
    return path


def previous_tag(root, version):
    try:
        result = subprocess.run(["git", "tag", "--list", "v*"], cwd=root, capture_output=True, text=True)
    except OSError:
        return None
    if result.returncode:
        return None
    current = version_key(version)
    tags = [tag for tag in result.stdout.split() if STABLE_TAG.match(tag) and version_key(tag[1:]) < current]
    return max(tags, key=lambda tag: version_key(tag[1:]), default=None)


def changed_since(root, ref, paths):
    """True or False when git can tell, None otherwise."""
    command = [
        "git", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "-U0",
        ref, "--", *paths,
    ]
    try:
        result = subprocess.run(command, cwd=root, capture_output=True, text=True, encoding="utf-8", errors="replace")
    except OSError:
        return None
    if result.returncode:
        return None
    in_hunk = False
    for line in result.stdout.splitlines():
        if line.startswith("diff --git "):
            in_hunk = False
        elif line.startswith("@@"):
            in_hunk = True
        elif in_hunk:
            if line[:1] in ("+", "-"):
                return True
        elif not line.startswith(DIFF_HEADERS):
            # New, deleted or binary files have no hunk lines to inspect.
            return True
    return False


def bridge_update(root, version):
    # The bridge is always updated with the plugin (ADR 0003); only Pages may stay as is.
    previous = previous_tag(root, version)
    pages = changed_since(root, previous, PAGES_SOURCES) if previous else None
    return {"previous": previous, "pages_changed": pages is not False}


def release_notes(version, plugin_zip, pages_zip, capabilities, worker, bridge):
    caps = ", ".join(f"`{item}`" for item in capabilities)
    guide = f"{REPO_URL}/tree/v{version}"
    russian = f"{REPO_URL}/blob/v{version}/README.ru.md"
    backup = (
        f"Перед обновлением сохрани `{WORKER_ASSET}` и архив плагина из предыдущего выпуска."
        if bridge["previous"] else
        "Если уже пользуешься тестовой сборкой, сохрани код своего Worker и резервную копию папки плагина."
    )
    lines = [
        f"# Sponsr for CrossPoint {version}",
        "",
        f"[English setup]({guide}#setup) · [Pages]({guide}#pages) · [Update]({guide}#update) · [Русский]({russian}#setup)",
        "",
        "**New in 0.6.1.** The bridge uses parse5 8.1.1, which fixes "
        "[GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84). "
        "Some posts with broken emoji characters could not be downloaded; now they can. The catalog and settings are unchanged.",
        "",
        "Each project lists all its available posts. At the start of the second line, "
        "`+` means downloaded and `x` means finished. "
        "New posts have no mark. Selecting a marked post downloads another copy. "
        "To continue reading, open the existing EPUB in **Browse Files**.",
        "",
        "Set up Sponsr from the reader’s **File Transfer** page on your computer. Open **Plugins → Sponsr** "
        "and choose **Set up from scratch** or **I already have a bridge**. The wizard guides you through "
        "connecting your personal Cloudflare Worker and D1 database. Choose a catalog language and optionally "
        "a download folder, then select **Test and save**.",
        "",
        f"Use the Worker and plugin from the same release ({version}). "
        "Update your existing Worker first, then immediately update the plugin. Mixed versions are not supported. "
        "Keep your D1 binding, secrets, `config.json`, `events.jsonl` and books. "
        "You can keep the saved bridge key by leaving its field blank at the same address.",
        "",
        "## Русский",
        "",
        "**Что нового в 0.6.1.** В мосте обновлён parse5 до 8.1.1 с исправлением "
        "[GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84). "
        "Некоторые статьи с повреждёнными символами эмодзи не скачивались, теперь скачиваются. Каталог и настройки не изменились.",
        "",
        "В каждом проекте видны все его доступные посты. В начале второй строки `+` — скачано, "
        "`x` — дочитано. У новых постов нет метки. Если выбрать пост с меткой, ридер скачает ещё одну копию. "
        "Чтобы продолжить чтение, открой сохранённый EPUB через **Browse Files**.",
        "",
        "Карточка Sponsr в Plugin Hub подсказывает, как открыть мастер настройки через **Передачу файлов**. "
        "Для настройки нужны браузер на компьютере, подписки Sponsr и аккаунт Cloudflare.",
        "",
        f"Используй плагин {version} с мостом {version}. Смешанные версии не поддерживаются. "
        f"Мост сообщает возможности {caps}.",
        "",
        "## Первая установка",
        "",
        "1. Установи плагин из **Plugin Hub → Community Plugins → Sponsr** "
        f"или распакуй `{plugin_zip}` в `/.crosspoint/plugins/` на SD-карте. Перезапусти ридер.",
        "2. Открой **Передача файлов → Подключиться к сети** на ридере. Перейди по адресу с экрана "
        "в браузере компьютера в той же доверенной сети. Выбери **Plugins → Sponsr → Настроить с нуля**. "
        f"Нажми **Сгенерировать ключ** и [скопируй его]({russian}#key). Сохрани ключ в менеджере паролей "
        "и оставь вкладку открытой. Если мост уже развёрнут, выбери **У меня уже есть мост** и перейди к подключению.",
        f"3. На шаге [развёртывания]({russian}#deploy) нажми **Deploy to Cloudflare** "
        f"или [загрузи код вручную]({russian}#manual-worker) из `{WORKER_ASSET}`. Выбери свободное имя Worker "
        f"и проверь имя новой базы D1. В секретах Worker укажи ключ моста в `BRIDGE_TOKEN` и "
        f"[значение cookie `SESS`]({russian}#sess) в `SPONSR_SESSION`.",
        f"4. Проверь **Bindings** у Worker. Если привязки `{DB_BINDING}` нет, создай базу D1 "
        f"и [подключи её]({russian}#d1) через **Add binding** → **D1 database** с именем переменной `{DB_BINDING}`.",
        "5. Вставь HTTPS-адрес моста в настройки плагина и нажми **Проверить и сохранить**. "
        f"Если ридер не видит workers.dev, [подключи Pages]({russian}#pages) с архивом `{pages_zip}`.",
        "",
        "## Обновление",
        "",
        f"{backup} При сбое верни обе части прежней версии.",
        "",
        f"**Обнови мост и плагин до {version} вместе.** Сначала обнови мост, сразу за ним плагин.",
        "",
        "### Мост",
        "",
        f"История постов хранится в базе Cloudflare D1 с привязкой `{DB_BINDING}` в аккаунте "
        "владельца моста. Таблицы мост создаёт сам при первом запросе, выполнять SQL не нужно. "
        f"Без привязки `{DB_BINDING}` мост не отдаёт списки постов.",
        "",
        "#### Обновление через браузер",
        "",
        f"1. Скачай `{WORKER_ASSET}` и `{CHECKSUMS}` из этого выпуска. Сравни вывод "
        f"`shasum -a 256 {WORKER_ASSET}` со строкой `{WORKER_ASSET}` в `{CHECKSUMS}`.",
        f"2. В панели Cloudflare открой **Workers & Pages**, затем свой прежний Worker "
        f"и **Bindings**. Если привязки `{DB_BINDING}` ещё нет, "
        f"нажми **Add binding** → **D1 database**, укажи имя переменной `{DB_BINDING}` и выбери "
        "прежнюю базу с историей. Если базы ещё не было, сначала создай её в разделе D1 панели Cloudflare. "
        f"Уже настроенную привязку `{DB_BINDING}` не меняй. В этой базе хранится история.",
        f"3. Открой **Edit code**, замени всё содержимое главного файла текстом из `{WORKER_ASSET}` "
        f"и нажми **Deploy**. Секреты `BRIDGE_TOKEN`, `SPONSR_SESSION` и привязка `{DB_BINDING}` "
        "сохраняются, вводить их заново не нужно.",
        f"4. Открой адрес моста в браузере. В ответе должно быть `\"version\":\"{version}\"`.",
        "",
        "#### Обновление через Wrangler",
        "",
        f"Сверь привязку `{DB_BINDING}` перед обновлением. Если базы D1 ещё нет, создай её в Cloudflare. "
        f"В [исходниках тега `v{version}`]({guide}) укажи `database_name` и `database_id` этой базы в локальной "
        "копии `worker/wrangler.toml`. Не публикуй настройки своего аккаунта.",
        "",
        f"Замени `{WORKER_NAME_PLACEHOLDER}` на имя Worker моста из **Workers & Pages** в том же "
        f"аккаунте Cloudflare. Без `--name` Wrangler возьмёт имя `{worker}` из `wrangler.toml`. "
        "Если мост создан под другим именем, прежний адрес останется на старой версии.",
        "",
        "```sh",
        "cd worker",
        "npm ci",
        "npm run wrangler -- login",
        f"npm run wrangler -- deploy --keep-vars --name {WORKER_NAME_PLACEHOLDER}",
        "```",
    ]

    lines += ["", "### Cloudflare Pages", ""]
    if bridge["pages_changed"]:
        lines += [
            f"Если ридер подключён через Cloudflare Pages, загрузи `{pages_zip}` новым развёртыванием "
            "того же проекта Pages. В корне архива лежит `_worker.js`. Привязка `SPONSR_WORKER` "
            "к Worker моста остаётся в настройках проекта.",
        ]
    else:
        lines += [
            "Обновлять проект Pages не нужно. Он только пересылает запросы мосту. "
            f"`{pages_zip}` нужен для новой установки через Pages.",
        ]

    lines += [
        "",
        "### Плагин",
        "",
        "Обнови плагин сразу после моста через **Plugin Hub → Community Plugins → Sponsr**.",
        "",
        f"Для ручной установки распакуй `{plugin_zip}` в `/.crosspoint/plugins/` на SD-карте. В архиве папка "
        "`sponsr/` только с файлами из `manifest.json`. При обновлении замени файлы в существующей "
        "папке `sponsr/`. Сохрани `config.json` с адресом и ключом моста и очередь `events.jsonl`. "
        "Оба файла остаются на ридере. После обновления проверь подключение в настройках плагина.",
        "",
        "## Контрольные суммы",
        "",
        f"В `{CHECKSUMS}` записаны SHA-256 модуля Worker и архивов плагина и Pages.",
        "",
    ]
    return "\n".join(lines)


def build(root, out, tag=None, bundler=bundle_worker, probe=probe_service):
    root, out = Path(root), Path(out)
    plugin = check_plugin(root)
    version = plugin["version"]
    if tag is not None:
        check_tag(tag, version)
    check_deploy_config(root)
    check_docs(root, plugin)
    capabilities = check_bridge(probe_standalone(root, probe), version)

    out.mkdir(parents=True, exist_ok=True)
    plugin_zip = build_plugin_zip(plugin, out)
    pages_zip = build_pages_zip(root, version, out)
    bundle = out / WORKER_ASSET
    if bundle.exists():
        bundle.unlink()
    bundler(root, bundle.resolve())
    if not bundle.is_file():
        raise ReleaseError(f"esbuild не создал {bundle}.")
    if check_bridge(probe_bundle(bundle, probe), version) != capabilities:
        raise ReleaseError("Собранный Worker сообщает другие capabilities, чем исходники.")

    checksums = write_checksums(out, [plugin_zip, pages_zip, bundle])
    bridge = bridge_update(root, version)
    notes = out / NOTES
    notes.write_text(
        release_notes(version, plugin_zip.name, pages_zip.name, capabilities, worker_name(root), bridge),
        encoding="utf-8",
    )
    return {
        "version": version, "plugin": plugin_zip, "pages": pages_zip, "worker": bundle,
        "checksums": checksums, "notes": notes, "bridge": bridge, "capabilities": capabilities,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("check", help="проверить манифесты, тег, ссылки README и GET / Worker")
    check.add_argument("--tag", help="тег выпуска vMAJOR.MINOR.PATCH")
    make = commands.add_parser("build", help="собрать файлы выпуска без публикации")
    make.add_argument("--tag", help="тег выпуска vMAJOR.MINOR.PATCH; без него собирается кандидат")
    make.add_argument("--out", default=str(ROOT / "dist"), help="папка для файлов выпуска")
    args = parser.parse_args(argv)

    try:
        if args.command == "check":
            plugin = check_plugin(ROOT)
            if args.tag is not None:
                check_tag(args.tag, plugin["version"])
            check_deploy_config(ROOT)
            check_docs(ROOT, plugin)
            capabilities = check_bridge(probe_standalone(ROOT, probe_service), plugin["version"])
            print(f"Версия {plugin['version']} совпадает в манифестах, ссылках README и Worker GET /. "
                  f"Worker запускается из отдельной копии {WORKER_DIR}/. "
                  f"Без привязки {DB_BINDING} Worker отказывает в списках. "
                  f"Возможности моста: {', '.join(capabilities)}.")
            return 0
        result = build(ROOT, args.out, args.tag)
    except ReleaseError as error:
        print(f"Ошибка выпуска: {error}", file=sys.stderr)
        return 1

    for key in ("plugin", "pages", "worker"):
        print(f"{sha256(result[key])}  {result[key]}")
    bridge = result["bridge"]
    print(f"Мост и плагин обновляются вместе. Обновление Pages: "
          f"{'нужно' if bridge['pages_changed'] else 'не нужно'} (предыдущий тег: {bridge['previous'] or 'нет'}).")
    print(f"Описание выпуска: {result['notes']}. Ничего не опубликовано.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
