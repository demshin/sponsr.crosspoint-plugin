import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release  # noqa: E402


VERSION = "1.2.3"
PLUGIN_FILES = ["manifest.json", "device.json", "plugin.js", "README.md"]
CAPABILITIES = ["catalog", "bundle", "epub", "images", "history"]
NO_HISTORY = (503, json.dumps({"code": "HISTORY_UNAVAILABLE", "error": "История недоступна."}))
WRANGLER = 'name = "sponsr-crosspoint"\nmain = "index.js"\n\n[[d1_databases]]\nbinding = "DB"\n'


def service(version=VERSION, capabilities=CAPABILITIES):
    body = {"service": "sponsr-crosspoint", "capabilities": list(capabilities)}
    if version is not None:
        body["version"] = version
    return 200, json.dumps(body)


def reply(root=None, lists=NO_HISTORY):
    status, body = root or service()
    return {"root": {"status": status, "body": body}, "lists": {"status": lists[0], "body": lists[1]}}


def fake_probe(module):
    return reply()


def fake_bundler(root, outfile):
    Path(outfile).write_text("export default {};\n")


def git(root, *args):
    # Personal git settings must not change what the tests observe.
    return subprocess.run(
        ["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid",
         "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.hooksPath=/dev/null",
         "-c", "core.attributesFile=/dev/null", *args],
        cwd=root, check=True, capture_output=True,
    )


def make_tree(root, version=VERSION, device_version=None, files=None, **manifest_extra):
    root = Path(root)
    plugin = root / "sponsr.crosspoint-plugin"
    plugin.mkdir(parents=True)
    manifest = {
        "name": "sponsr", "title": "Sponsr", "description": "Test plugin.", "version": version,
        "author": "test", "mount": "settings",
        "compatibility": {"firmware_family": ["crosspoint"], "plugin_api_min": 1, "requires": []},
        "files": PLUGIN_FILES if files is None else files,
    }
    manifest.update(manifest_extra)
    (plugin / "manifest.json").write_text(json.dumps(manifest))
    (plugin / "device.json").write_text(json.dumps({"version": device_version or version}))
    (plugin / "plugin.js").write_text("// plugin\n")
    (plugin / "README.md").write_text("readme\n")
    # Runtime settings of the reader must never reach the archive.
    (plugin / "config.json").write_text('{"token":"test-secret"}')
    (root / "pages/public").mkdir(parents=True)
    (root / "pages/public/_worker.js").write_text("export default {};\n")
    (root / "worker").mkdir()
    (root / "worker/index.js").write_text("// worker v1\n")
    (root / "worker/wrangler.toml").write_text(WRANGLER)
    (root / "worker/package.json").write_text(json.dumps({"cloudflare": {"bindings": {
        "BRIDGE_TOKEN": {"description": "Bridge key."},
        "SPONSR_SESSION": {"description": "SESS cookie."},
        "DB": {"description": "Post history."},
    }}}))
    (root / "worker/.dev.vars.example").write_text(
        'BRIDGE_TOKEN="example-bridge-key"\nSPONSR_SESSION="example-sess"\n'
    )
    return plugin


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.tmp = Path(self.folder.name)

    def build(self, root, out, **options):
        return release.build(root, out, bundler=fake_bundler, probe=fake_probe, **options)

    def test_plugin_zip_contains_only_manifest_files_inside_plugin_folder(self):
        make_tree(self.tmp / "repo")
        result = self.build(self.tmp / "repo", self.tmp / "dist", tag="v1.2.3")
        self.assertEqual(result["plugin"].name, "sponsr.crosspoint-plugin-1.2.3.zip")
        with zipfile.ZipFile(result["plugin"]) as archive:
            self.assertEqual(archive.namelist(), ["sponsr/"] + ["sponsr/" + name for name in PLUGIN_FILES])
            self.assertEqual(archive.read("sponsr/plugin.js"), b"// plugin\n")
            self.assertTrue(all(info.date_time == release.ZIP_DATE for info in archive.infolist()))

    def test_pages_zip_has_worker_at_root(self):
        make_tree(self.tmp / "repo")
        result = self.build(self.tmp / "repo", self.tmp / "dist")
        with zipfile.ZipFile(result["pages"]) as archive:
            self.assertEqual(archive.namelist(), ["_worker.js"])

    def test_pages_zip_refuses_hidden_files(self):
        make_tree(self.tmp / "repo")
        (self.tmp / "repo/pages/public/.dev.vars").write_text("BRIDGE_TOKEN=test-secret\n")
        with self.assertRaisesRegex(release.ReleaseError, "Скрытый"):
            self.build(self.tmp / "repo", self.tmp / "dist")

    def test_builds_are_byte_identical(self):
        make_tree(self.tmp / "repo")
        first = self.build(self.tmp / "repo", self.tmp / "one")
        second = self.build(self.tmp / "repo", self.tmp / "two")
        for key in ("plugin", "pages", "worker", "checksums"):
            self.assertEqual(first[key].read_bytes(), second[key].read_bytes(), key)

    def test_checksums_cover_every_asset(self):
        make_tree(self.tmp / "repo")
        result = self.build(self.tmp / "repo", self.tmp / "dist")
        lines = result["checksums"].read_text().splitlines()
        names = [line[66:] for line in lines]
        self.assertEqual(names, sorted([result["plugin"].name, result["pages"].name, "sponsr-worker.js"]))
        for line in lines:
            digest, name = line[:64], line[66:]
            self.assertEqual(line[64:66], "  ")
            self.assertEqual(hashlib.sha256((self.tmp / "dist" / name).read_bytes()).hexdigest(), digest)

    def test_tag_must_be_stable_and_match_manifests(self):
        release.check_tag("v1.2.3", VERSION)
        for tag in ("v1.2.4", "1.2.3", "v1.2.3-rc.1", "v01.2.3", "v1.2", "", None):
            with self.assertRaises(release.ReleaseError, msg=tag):
                release.check_tag(tag, VERSION)
        make_tree(self.tmp / "repo")
        with self.assertRaisesRegex(release.ReleaseError, "Тег"):
            self.build(self.tmp / "repo", self.tmp / "dist", tag="v1.2.4")

    def test_device_and_manifest_versions_must_match(self):
        make_tree(self.tmp / "repo", device_version="1.2.2")
        with self.assertRaisesRegex(release.ReleaseError, "device.json"):
            release.check_plugin(self.tmp / "repo")

    def test_manifest_rejects_unsafe_or_incomplete_file_lists(self):
        cases = [
            ["manifest.json", "device.json", "../escape.js"],
            ["manifest.json", "device.json", "/absolute.js"],
            ["manifest.json", "device.json", ".env"],
            ["manifest.json", "device.json", "sub/.hidden"],
            ["manifest.json", "device.json", "config.json"],
            ["manifest.json", "device.json", "events.jsonl"],
            ["manifest.json", "device.json", "missing.js"],
            ["manifest.json", "device.json", "a\\b.js"],
            ["manifest.json", "device.json", "device.json"],
            ["device.json", "plugin.js"],
            ["manifest.json", "README.md"],
            [],
        ]
        for index, files in enumerate(cases):
            root = self.tmp / f"case{index}"
            make_tree(root, files=files)
            with self.assertRaises(release.ReleaseError, msg=files):
                release.check_plugin(root)

    def test_manifest_limits_and_folder_name(self):
        make_tree(self.tmp / "large", description="x" * release.MANIFEST_LIMIT)
        with self.assertRaisesRegex(release.ReleaseError, "8 КиБ"):
            release.check_plugin(self.tmp / "large")
        make_tree(self.tmp / "renamed", name="other")
        with self.assertRaisesRegex(release.ReleaseError, "manifest.name"):
            release.check_plugin(self.tmp / "renamed")
        make_tree(self.tmp / "prerelease", version="1.2.3-rc.1")
        with self.assertRaisesRegex(release.ReleaseError, "MAJOR"):
            release.check_plugin(self.tmp / "prerelease")

    def test_worker_must_report_release_version(self):
        self.assertEqual(release.check_service(*service(), VERSION), CAPABILITIES)
        with self.assertRaisesRegex(release.ReleaseError, "version"):
            release.check_service(*service(version=None), VERSION)
        with self.assertRaisesRegex(release.ReleaseError, "0.3.0"):
            release.check_service(*service(version="0.3.0"), VERSION)
        with self.assertRaisesRegex(release.ReleaseError, "capabilities"):
            release.check_service(*service(capabilities=()), VERSION)
        with self.assertRaisesRegex(release.ReleaseError, "service"):
            release.check_service(200, json.dumps({"service": "other", "version": VERSION}), VERSION)
        with self.assertRaisesRegex(release.ReleaseError, "503"):
            release.check_service(503, "{}", VERSION)

    def test_worker_must_report_post_history(self):
        # Release notes promise history in D1; a bridge without it breaks the paired plugin.
        with self.assertRaisesRegex(release.ReleaseError, "history"):
            release.check_service(*service(capabilities=("catalog", "bundle", "epub", "images")), VERSION)

    def test_worker_without_db_binding_refuses_lists(self):
        self.assertEqual(release.check_bridge(reply(), VERSION), CAPABILITIES)
        for lists in [
            (200, json.dumps({"lists": []})),
            (503, json.dumps({"code": "NOT_CONFIGURED", "error": "x"})),
            (401, json.dumps({"code": "BAD_KEY", "error": "x"})),
            (503, "not json"),
        ]:
            with self.assertRaisesRegex(release.ReleaseError, "DB", msg=lists):
                release.check_bridge(reply(lists=lists), VERSION)

    def test_bundle_must_report_the_same_service(self):
        make_tree(self.tmp / "repo")

        def probe(module):
            return reply() if module.name == "index.js" else reply(root=service(version="0.0.1"))

        with self.assertRaisesRegex(release.ReleaseError, "0.0.1"):
            release.build(self.tmp / "repo", self.tmp / "dist", bundler=fake_bundler, probe=probe)

    def test_bundle_must_require_the_db_binding(self):
        make_tree(self.tmp / "repo")

        def probe(module):
            return reply() if module.name == "index.js" else reply(lists=(200, "{}"))

        with self.assertRaisesRegex(release.ReleaseError, "DB"):
            release.build(self.tmp / "repo", self.tmp / "dist", bundler=fake_bundler, probe=probe)

    def test_deploy_form_secrets_are_placeholders_with_descriptions(self):
        make_tree(self.tmp / "repo")
        self.assertEqual(release.check_deploy_config(self.tmp / "repo"), ["BRIDGE_TOKEN", "SPONSR_SESSION"])
        (self.tmp / "repo/worker/.dev.vars.example").write_text(
            'BRIDGE_TOKEN="0123456789abcdef"\nSPONSR_SESSION="example-sess"\n'
        )
        with self.assertRaisesRegex(release.ReleaseError, "фиктивное"):
            release.check_deploy_config(self.tmp / "repo")
        (self.tmp / "repo/worker/.dev.vars.example").write_text('BRIDGE_TOKEN="example-key"\n')
        with self.assertRaisesRegex(release.ReleaseError, "SPONSR_SESSION"):
            release.check_deploy_config(self.tmp / "repo")

    def test_deploy_config_provisions_d1_without_account_specific_ids(self):
        cases = {
            "no binding": 'name = "sponsr-crosspoint"\nmain = "index.js"\n',
            "other binding": WRANGLER.replace('"DB"', '"HISTORY"'),
            "two databases": WRANGLER + '\n[[d1_databases]]\nbinding = "OTHER"\n',
            # A fixed ID points every reader at the author's database and blocks provisioning.
            "database id": WRANGLER + 'database_id = "00000000-0000-0000-0000-000000000000"\n',
            "preview id": WRANGLER + 'preview_database_id = "00000000-0000-0000-0000-000000000000"\n',
            # history.js creates its own tables; a migrations folder would be a second schema.
            "migrations": WRANGLER + 'migrations_dir = "migrations"\n',
            "account id": 'account_id = "0123456789abcdef0123456789abcdef"\n' + WRANGLER,
            "not toml": WRANGLER + "[[d1_databases\n",
        }
        for case, text in cases.items():
            root = self.tmp / case.replace(" ", "-")
            make_tree(root)
            (root / "worker/wrangler.toml").write_text(text)
            with self.assertRaises(release.ReleaseError, msg=case):
                release.check_deploy_config(root)

        root = self.tmp / "no-description"
        make_tree(root)
        package = json.loads((root / "worker/package.json").read_text())
        del package["cloudflare"]["bindings"]["DB"]
        (root / "worker/package.json").write_text(json.dumps(package))
        with self.assertRaisesRegex(release.ReleaseError, "DB"):
            release.check_deploy_config(root)

    def test_release_notes_require_paired_update_with_d1(self):
        make_tree(self.tmp / "repo")
        result = self.build(self.tmp / "repo", self.tmp / "dist", tag="v1.2.3")
        notes = result["notes"].read_text()
        self.assertIn("Обнови мост и плагин до 1.2.3 вместе", notes)
        self.assertIn("Смешанные версии не поддерживаются", notes)
        self.assertNotIn("независимо", notes)
        self.assertNotIn("**Нет.**", notes)
        self.assertIn("sponsr-worker.js", notes)
        self.assertIn('"version":"1.2.3"', notes)
        self.assertIn("sponsr.crosspoint-plugin-1.2.3.zip", notes)
        self.assertIn("/.crosspoint/plugins/", notes)
        # First deploy: the Deploy button creates the database, tables need no SQL.
        self.assertIn("Deploy to Cloudflare", notes)
        self.assertIn("SQL", notes)
        # Existing bridge in the browser: the binding has to be added before the new code.
        self.assertIn("**Add binding** → **D1 database**", notes)
        self.assertLess(notes.index("**Add binding**"), notes.index("**Edit code**"))
        self.assertIn("`DB`", notes)
        # A bridge created under another name must not be missed by the default from wrangler.toml.
        deploys = [line for line in notes.splitlines() if "wrangler -- deploy" in line]
        self.assertEqual(deploys, ["npm run wrangler -- deploy --keep-vars --name <имя-worker>"])
        self.assertIn("Замени `<имя-worker>` на имя Worker моста", notes)
        self.assertIn("database_id", notes)
        self.assertIn("events.jsonl", notes)
        # The plugin is updated right after the bridge, in the same pass.
        self.assertLess(notes.index("## Мост"), notes.index("## Плагин"))

    def test_release_notes_cover_pages_changes(self):
        changed = release.release_notes(VERSION, "plugin.zip", "pages.zip", CAPABILITIES, "sponsr-crosspoint",
                                        {"previous": "v1.2.2", "pages_changed": True})
        self.assertIn("загрузи `pages.zip` новым развёртыванием", changed)
        unchanged = release.release_notes(VERSION, "plugin.zip", "pages.zip", CAPABILITIES, "sponsr-crosspoint",
                                          {"previous": "v1.2.2", "pages_changed": False})
        self.assertIn("Обновлять проект Pages не нужно", unchanged)

    def test_worker_name_comes_from_wrangler_config(self):
        make_tree(self.tmp / "repo")
        self.assertEqual(release.worker_name(self.tmp / "repo"), "sponsr-crosspoint")
        (self.tmp / "repo/worker/wrangler.toml").write_text(WRANGLER.replace("sponsr-crosspoint", "my-bridge"))
        self.assertEqual(release.worker_name(self.tmp / "repo"), "my-bridge")

    @unittest.skipUnless(shutil.which("git"), "git is not installed")
    def test_pages_update_follows_changes_since_previous_stable_tag(self):
        root = self.tmp / "repo"
        make_tree(root)
        git(root, "init", "-q")
        git(root, "add", "-A")
        git(root, "commit", "-qm", "base")
        for tag in ("v1.2.2", "v1.2.3-rc.1", "v2.0.0"):
            git(root, "tag", tag)

        self.assertEqual(release.bridge_update(root, VERSION), {"previous": "v1.2.2", "pages_changed": False})
        (root / "worker/index.js").write_text("// worker v2\n")
        self.assertFalse(release.bridge_update(root, VERSION)["pages_changed"])
        (root / "pages/public/_worker.js").write_text("// pages v2\n")
        self.assertTrue(release.bridge_update(root, VERSION)["pages_changed"])
        # A new file has no hunk lines yet still changes the Pages upload.
        (root / "pages/public/_worker.js").write_text("export default {};\n")
        self.assertFalse(release.bridge_update(root, VERSION)["pages_changed"])
        (root / "pages/public/extra.js").write_text("")
        git(root, "add", "pages/public/extra.js")
        self.assertTrue(release.bridge_update(root, VERSION)["pages_changed"])
        # Without an earlier stable release the Pages upload is always needed.
        self.assertEqual(release.bridge_update(root, "1.2.2"), {"previous": None, "pages_changed": True})
        # An unknown ref leaves git unable to tell, which must ask for an update.
        self.assertIsNone(release.changed_since(root, "v9.9.9", release.PAGES_SOURCES))

    @unittest.skipUnless(shutil.which("git"), "git is not installed")
    def test_package_text_files_are_checked_out_with_lf(self):
        root = release.ROOT
        if subprocess.run(["git", "rev-parse", "--git-dir"], cwd=root, capture_output=True).returncode:
            self.skipTest("the repository is not a git checkout")
        plugin = release.check_plugin(root)
        paths = [f"{plugin['dir'].name}/{member}" for member in plugin["files"]]
        public = root / "pages/public"
        paths += [path.relative_to(root).as_posix() for path in sorted(public.rglob("*")) if path.is_file()]
        paths += ["worker/index.js", "worker/catalog.js"]
        output = git(root, "check-attr", "eol", "--", *paths).stdout.decode()
        attributes = dict(line.rsplit(": eol: ", 1) for line in output.splitlines())
        self.assertEqual(attributes, {path: "lf" for path in paths})

    @unittest.skipUnless(shutil.which("git"), "git is not installed")
    def test_gitattributes_override_autocrlf_on_checkout(self):
        def checkout_with_autocrlf(root, attributes):
            root.mkdir()
            git(root, "init", "-q")
            if attributes:
                shutil.copyfile(release.ROOT / ".gitattributes", root / ".gitattributes")
            (root / "LICENSE").write_bytes(b"line one\nline two\n")
            git(root, "-c", "core.autocrlf=false", "add", "-A")
            git(root, "-c", "core.autocrlf=false", "commit", "-qm", "base")
            (root / "LICENSE").unlink()
            git(root, "-c", "core.autocrlf=true", "checkout", "--", "LICENSE")
            return (root / "LICENSE").read_bytes()

        # Without the attributes autocrlf rewrites the file, which proves the check can see it.
        self.assertEqual(checkout_with_autocrlf(self.tmp / "plain", False), b"line one\r\nline two\r\n")
        self.assertEqual(checkout_with_autocrlf(self.tmp / "pinned", True), b"line one\nline two\n")

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_node_probe_calls_worker_without_db_and_network(self):
        module = self.tmp / "fixture.mjs"
        module.write_text(
            "export default { async fetch(request, env) {\n"
            "  const path = new URL(request.url).pathname;\n"
            "  if (request.method !== 'GET') return new Response('', { status: 405 });\n"
            "  if (path === '/') return Response.json({ service: 'sponsr-crosspoint', version: '9.8.7',\n"
            "    capabilities: ['catalog', 'bundle', 'epub', 'images', 'history'] });\n"
            "  if (request.headers.get('Authorization') !== 'Bearer ' + env.BRIDGE_TOKEN || !env.SPONSR_SESSION)\n"
            "    return Response.json({ code: 'BAD_KEY' }, { status: 401 });\n"
            "  // The probe must never reach Sponsr or Cloudflare.\n"
            "  try { await fetch('https://sponsr.ru/'); return new Response('network', { status: 500 }); }\n"
            "  catch {}\n"
            "  if (path === '/lists' && !env.DB) return Response.json({ code: 'HISTORY_UNAVAILABLE' }, { status: 503 });\n"
            "  return new Response('', { status: 404 });\n"
            "} };\n"
        )
        self.assertEqual(release.check_bridge(release.probe_service(module), "9.8.7"), CAPABILITIES)

    def test_repository_metadata_passes_static_checks(self):
        plugin = release.check_plugin(release.ROOT)
        self.assertEqual(plugin["name"], "sponsr")
        self.assertEqual(release.check_deploy_config(release.ROOT), ["BRIDGE_TOKEN", "SPONSR_SESSION"])
        self.assertEqual(release.worker_name(release.ROOT), "sponsr-crosspoint")


if __name__ == "__main__":
    unittest.main()
