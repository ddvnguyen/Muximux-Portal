#!/usr/bin/python3
"""Regression tests for M-535: a live local port must reach the portal.

Two independent failures made "open port <n>" do nothing:

  * portal-scan wrote ports.dynamic.json into the install root while every
    reader loads it from portslib.home() (PORTAL_CONFIG_DIR), so the scan
    result was never seen by the gateway, the lease API or the Ports page;
  * the lease-api registry handed merge() an empty listening set, which drops
    every dynamic and registered row.

Run: cd portal && python3 -m unittest tests.test_port_visibility -v
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "lib"))
import portslib  # noqa: E402

TMP_BASE = os.environ.get("PORTS_TEST_TMP", "/mnt/workspace/tmp")

SCAN_YAML = """\
version: 1
alloc:
  range: [45000, 45999]
dynamic:
  - id: agents.opencode
    app: agents
    lane: none
    role: opencode
    match: "python3 -c .*m535-listener"
    portal: {title: opencode, tab: auto}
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

DYNAMIC_ENTRY = {
    "id": "agents.opencode", "app": "agents", "lane": "none",
    "role": "opencode", "port": 0, "bind": "127.0.0.1",
    "unit": "", "health": "",
    "portal": {"title": "opencode", "tab": "auto"},
}


def tmp_dir(prefix):
    os.makedirs(TMP_BASE, exist_ok=True)
    return tempfile.mkdtemp(prefix=prefix, dir=TMP_BASE)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Listener:
    """A real listening process whose cmdline matches the dynamic rule."""

    def __init__(self, port):
        self.port = port
        code = ("import socket,time;"
                f"s=socket.socket();s.bind(('127.0.0.1',{port}));s.listen(1);"
                "time.sleep(60)  # m535-listener")
        self.proc = subprocess.Popen([sys.executable, "-c", code],
                                     stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL)

    def wait(self, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                socket.create_connection(("127.0.0.1", self.port), 0.2).close()
                return
            except OSError:
                time.sleep(0.05)
        raise AssertionError("listener did not start")

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()


class ScanWritesToConfigHomeTest(unittest.TestCase):
    """portal-scan must write the scan result where the readers look."""

    def setUp(self):
        self.root = tmp_dir("m535-root-")
        self.home = tmp_dir("m535-home-")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.addCleanup(shutil.rmtree, self.home, ignore_errors=True)
        with open(os.path.join(self.root, "dynamic-rules.tsv"), "w") as f:
            f.write("# no legacy rules\n")
        with open(os.path.join(self.root, "services.tsv"), "w") as f:
            f.write("# no static services\n")
        with open(os.path.join(self.home, "ports.yaml"), "w") as f:
            f.write(SCAN_YAML)
        os.makedirs(os.path.join(self.root, "bin"))
        stub = os.path.join(self.root, "bin", "portal-sync")
        with open(stub, "w") as f:
            f.write("#!/bin/sh\nexit 0\n")
        os.chmod(stub, 0o755)

    def test_scan_writes_dynamic_json_to_home(self):
        port = free_port()
        listener = Listener(port)
        self.addCleanup(listener.stop)
        listener.wait()

        env = dict(os.environ, PORTAL_ROOT=self.root, PORTS_HOME=self.home)
        env.pop("PORTAL_CONFIG_DIR", None)
        r = subprocess.run([sys.executable, os.path.join(ROOT, "bin", "portal-scan")],
                           env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)

        cfg_path = os.path.join(self.home, portslib.DYNAMIC_FILE)
        self.assertTrue(os.path.exists(cfg_path), r.stdout + r.stderr)
        with open(cfg_path) as f:
            data = json.load(f)
        self.assertEqual([e["port"] for e in data["entries"]], [port])
        self.assertFalse(os.path.exists(os.path.join(self.root, portslib.DYNAMIC_FILE)))


class RegistryVisibilityTest(unittest.TestCase):
    """The registry the Ports page reads must include a live dynamic port."""

    def setUp(self):
        self.home = tmp_dir("m535-reg-")
        self.addCleanup(shutil.rmtree, self.home, ignore_errors=True)
        with open(os.path.join(self.home, "ports.yaml"), "w") as f:
            f.write(SCAN_YAML)

        self.port = free_port()
        listener = Listener(self.port)
        self.addCleanup(listener.stop)
        listener.wait()

        entry = dict(DYNAMIC_ENTRY, port=self.port)
        with open(os.path.join(self.home, portslib.DYNAMIC_FILE), "w") as f:
            json.dump({"generated_at": portslib.ts(), "entries": [entry]}, f)

        self.old_home = os.environ.get("PORTS_HOME")
        os.environ["PORTS_HOME"] = self.home
        self.addCleanup(self._restore_home)

    def _restore_home(self):
        if self.old_home is None:
            os.environ.pop("PORTS_HOME", None)
        else:
            os.environ["PORTS_HOME"] = self.old_home

    def test_live_dynamic_entry_is_listed(self):
        rows = portslib.merged_rows()
        self.assertIn(self.port, [r["port"] for r in rows])

    def test_empty_listening_set_hides_it(self):
        # The M-535 regression: merge() with no listeners drops the row, and
        # the endpoint used to pass exactly that.
        reg = portslib.load_registry(self.home)
        rows = portslib.merge(reg, portslib.load_dynamic(), [], set())
        self.assertNotIn(self.port, [r["port"] for r in rows])


if __name__ == "__main__":
    unittest.main()
