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


ROOT = Path(__file__).resolve().parent.parent
SERVICE = "sponsr-crosspoint"
# Pinned so that local and CI bundles are byte-identical; bump deliberately.
ESBUILD_VERSION = "0.25.5"
WORKER_ASSET = "sponsr-worker.js"
# Left unquoted on purpose: pasted unchanged, the shell rejects it before Wrangler runs.
WORKER_NAME_PLACEHOLDER = "<имя-worker>"
CHECKSUMS = "SHA256SUMS"
NOTES = "release-notes.md"
MANIFEST_LIMIT = 8 * 1024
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
DB_KEYS = {"binding", "database_name"}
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
    for member in files:
        path = plugin / member
        if path.is_symlink() or not path.is_file():
            raise ReleaseError(f"Файл {member} из manifest.files отсутствует или не обычный файл.")
    if "device.json" in files:
        device = read_json(plugin / "device.json")
        device_version = device.get("version") if isinstance(device, dict) else None
        if device_version != version:
            raise ReleaseError(f"Версия device.json {device_version!r} не совпадает с manifest.json {version}.")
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
    check_wrangler(read_wrangler(root))
    return sorted(names)


def read_wrangler(root):
    path = Path(root) / "worker/wrangler.toml"
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ReleaseError(f"Не удалось прочитать {path}: {error}") from None


def check_wrangler(config):
    # A pinned account would send every reader's deploy to the author's account.
    if "account_id" in config:
        raise ReleaseError("В worker/wrangler.toml не должно быть account_id.")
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
    try:
        name = read_wrangler(root).get("name")
    except ReleaseError:
        return SERVICE
    return name if isinstance(name, str) and name else SERVICE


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
    archive = Path(out) / f"sponsr-pages-{version}.zip"
    write_zip(archive, entries)
    return archive


def bundle_worker(root, outfile):
    command = [
        "npx", "--yes", f"esbuild@{ESBUILD_VERSION}", "worker/index.js",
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
    lines = [
        f"# Sponsr для CrossPoint {version}",
        "",
        f"**Обнови мост и плагин до {version} вместе:** сначала мост, сразу за ним плагин. "
        f"Смешанные версии не поддерживаются: плагин {version} работает только с мостом {version}. "
        f"Мост {version} сообщает возможности: {caps}.",
        "",
        f"Перед обновлением сохрани `{WORKER_ASSET}` и архив плагина из предыдущего выпуска. "
        "При сбое верни обе части прежней версии.",
        "",
        "## Мост",
        "",
        f"История постов хранится в базе Cloudflare D1 с привязкой `{DB_BINDING}` в аккаунте "
        "владельца моста. Таблицы мост создаёт сам при первом запросе, выполнять SQL не нужно. "
        f"Без привязки `{DB_BINDING}` мост не отдаёт списки постов.",
        "",
        "### Новая установка",
        "",
        f"Кнопка **Deploy to Cloudflare** в README создаёт Worker и базу D1 для привязки `{DB_BINDING}`. "
        "В форме развёртывания введи `BRIDGE_TOKEN` и `SPONSR_SESSION`.",
        "",
        "### Обновление через браузер",
        "",
        f"1. Скачай `{WORKER_ASSET}` и `{CHECKSUMS}` из этого выпуска. Сравни вывод "
        f"`shasum -a 256 {WORKER_ASSET}` со строкой `{WORKER_ASSET}` в `{CHECKSUMS}`.",
        f"2. В панели Cloudflare открой **Workers & Pages**, затем Worker моста "
        f"(по умолчанию `{worker}`) и **Bindings**. Если привязки `{DB_BINDING}` ещё нет, "
        f"нажми **Add binding** → **D1 database**, укажи имя переменной `{DB_BINDING}` и выбери "
        "отдельную базу для моста. Если базы ещё нет, сначала создай её в разделе D1 панели Cloudflare. "
        f"Уже настроенную привязку `{DB_BINDING}` не меняй: в этой базе хранится история.",
        f"3. Открой **Edit code**, замени всё содержимое главного файла текстом из `{WORKER_ASSET}` "
        f"и нажми **Deploy**. Секреты `BRIDGE_TOKEN`, `SPONSR_SESSION` и привязка `{DB_BINDING}` "
        "сохраняются, вводить их заново не нужно.",
        f"4. Открой адрес моста в браузере. В ответе должно быть `\"version\":\"{version}\"`.",
        "",
        "### Обновление через Wrangler",
        "",
        f"Для существующей базы D1 сверь привязку `{DB_BINDING}` перед обновлением. "
        "В локальной копии worker/wrangler.toml укажи её `database_name` и `database_id` "
        "после выбора тега и до запуска Wrangler. Не публикуй настройки своего аккаунта.",
        "",
        "```sh",
        f"git checkout v{version}",
        "cd worker",
        "npm ci",
        f"npm run wrangler -- deploy --keep-vars --name {WORKER_NAME_PLACEHOLDER}",
        "```",
        "",
        f"Замени `{WORKER_NAME_PLACEHOLDER}` на имя Worker моста из **Workers & Pages** в том же "
        f"аккаунте Cloudflare. Без `--name` Wrangler обновит Worker `{worker}` из `wrangler.toml`: "
        "если мост создан под другим именем, прежний адрес останется на старой версии.",
        "",
        f"Если привязки `{DB_BINDING}` ещё нет, создай отдельную базу для моста. "
        "После установки проверь подключение в настройках плагина.",
    ]

    lines += ["", "## Cloudflare Pages", ""]
    if bridge["pages_changed"]:
        lines += [
            f"Если ридер подключён через Cloudflare Pages, загрузи `{pages_zip}` новым развёртыванием "
            "того же проекта Pages. В корне архива лежит `_worker.js`. Привязка `SPONSR_WORKER` "
            "к Worker моста остаётся в настройках проекта.",
        ]
    else:
        lines += [
            "Обновлять проект Pages не нужно: он только пересылает запросы мосту. "
            f"`{pages_zip}` нужен для новой установки через Pages.",
        ]

    lines += [
        "",
        "## Плагин",
        "",
        "Обнови плагин сразу после моста: **Plugin Hub → Community Plugins → Sponsr**.",
        "",
        f"Вручную: распакуй `{plugin_zip}` в `/.crosspoint/plugins/` на SD-карте. В архиве папка "
        "`sponsr/` только с файлами из `manifest.json`. При обновлении замени файлы в существующей "
        "папке `sponsr/`. Сохрани `config.json` с адресом и ключом моста и очередь `events.jsonl`. "
        "Оба файла остаются на ридере.",
        "",
        "## Контрольные суммы",
        "",
        f"SHA-256 всех файлов выпуска — в `{CHECKSUMS}`.",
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
    capabilities = check_bridge(probe(root / "worker/index.js"), version)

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
    check = commands.add_parser("check", help="проверить манифесты, тег и GET / Worker")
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
            capabilities = check_bridge(probe_service(ROOT / "worker/index.js"), plugin["version"])
            print(f"Версия {plugin['version']} совпадает в манифестах и Worker GET /. "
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
