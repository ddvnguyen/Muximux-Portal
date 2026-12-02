"""M-702: main must be deployable without env vars and without dropping live rows.

Covers:
  * portslib.home() falls back to the deployed site-config dir (so a bare
    `bin/ports list --json` reads the same registry as the services);
  * the live ports.yaml apps (paperclip, omnilogue) validate on main;
  * lease-api's public-host matcher includes live dynamic ports -- the
    `merge(..., set())` call used to drop every one of them.
"""
import importlib.machinery
import importlib.util
import json
import os
import shutil
import socket
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "lib"))
import portslib  # noqa: E402

loader = importlib.machinery.SourceFileLoader("lease_api", str(ROOT / "bin/lease-api"))
lease_api = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(lease_api)

TMP_BASE = os.environ.get("PORTS_TEST_TMP", "/mnt/workspace/tmp")

MINI_YAML = """\
version: 1
alloc: {range: [45000, 45999]}
dynamic: []
ignore: [22]
static:
  - id: dsh-x.web
    app: dsh
    lane: x
    role: web
    port: 3181
    bind: 127.0.0.1
    unit: ""
    health: ""
    portal: {title: DSH-X, tab: true}
"""


def tmp_home():
    os.makedirs(TMP_BASE, exist_ok=True)
    home = tempfile.mkdtemp(prefix="m702-reg-", dir=TMP_BASE)
    with open(os.path.join(home, "ports.yaml"), "w") as f:
        f.write(MINI_YAML)
    return home


class HomeDefaultTest(unittest.TestCase):
    def setUp(self):
        self.old = {k: os.environ.get(k) for k in
                    (portslib.ENV_CONFIG_DIR, portslib.ENV_HOME)}

    def tearDown(self):
        for key, value in self.old.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def test_default_home_is_the_live_site_config_dir(self):
        self.assertEqual(portslib.DEFAULT_HOME, "/mnt/workspace/portal-config")
        for key in (portslib.ENV_CONFIG_DIR, portslib.ENV_HOME):
            os.environ.pop(key, None)
        self.assertEqual(portslib.home(), "/mnt/workspace/portal-config")

    def test_config_dir_still_takes_precedence(self):
        os.environ[portslib.ENV_CONFIG_DIR] = "/some/other/config"
        os.environ[portslib.ENV_HOME] = "/some/other/home"
        self.assertEqual(portslib.home(), "/some/other/config")


class LiveAppsTest(unittest.TestCase):
    def test_live_apps_validate(self):
        self.assertTrue({"paperclip", "omnilogue"} <= portslib.APPS)
        import yaml
        data = yaml.safe_load(MINI_YAML)
        entry = dict(data["static"][0])
        for name, port in (("paperclip", 45981), ("omnilogue", 45982)):
            data["static"].append(dict(entry, id=f"{name}-none.web",
                                       app=name, lane="none", port=port))
        portslib.validate(data)  # must not raise RegistryError


class LoadRegistryPortsTest(unittest.TestCase):
    def setUp(self):
        self.home = tmp_home()
        self.addCleanup(shutil.rmtree, self.home, ignore_errors=True)
        self.old = {k: os.environ.get(k) for k in
                    (portslib.ENV_CONFIG_DIR, portslib.ENV_HOME)}
        os.environ[portslib.ENV_HOME] = self.home
        os.environ.pop(portslib.ENV_CONFIG_DIR, None)
        self.addCleanup(self._restore)

    def _restore(self):
        for key, value in self.old.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def test_live_dynamic_port_is_returned(self):
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        self.addCleanup(listener.close)
        port = listener.getsockname()[1]
        entry = {"id": "paperclip-none.engine", "app": "paperclip", "lane": "none",
                 "role": "engine", "port": port,
                 "portal": {"title": "Paperclip", "tab": "auto"},
                 "last_seen": portslib.ts()}
        with open(os.path.join(self.home, portslib.DYNAMIC_FILE), "w") as f:
            json.dump({"generated_at": portslib.ts(), "entries": [entry]}, f)

        rows = lease_api.load_registry_ports()
        self.assertIn({"id": entry["id"], "port": port}, rows)


if __name__ == "__main__":
    unittest.main()
