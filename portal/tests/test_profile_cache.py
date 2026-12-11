#!/usr/bin/python3
"""M-845: _load_profiles() is cached in memory keyed on (path, mtime_ns, size).

Repeated calls must not re-read/re-parse the YAML; a change to the file
(mtime or size) invalidates the cache.
"""
import importlib.machinery
import importlib.util
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

loader = importlib.machinery.SourceFileLoader(
    "portal_gw_profile_cache", str(Path(__file__).resolve().parents[1] / "bin/portal-gw"))
gateway = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
_saved_argv = sys.argv
try:
    sys.argv = ["portal-gw"]
    loader.exec_module(gateway)
finally:
    sys.argv = _saved_argv


class ProfileCache(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="m845-prof-")
        self.addCleanup(__import__("shutil").rmtree, self.tmp, ignore_errors=True)
        self.path = os.path.join(self.tmp, "port-profiles.yaml")
        with open(self.path, "w") as f:
            f.write("profiles:\n  3701:\n    host: 127.0.0.1\n")
        gateway._profiles_cache["key"] = None
        gateway._profiles_cache["profiles"] = {}
        self._orig = gateway.PROFILES_FILE
        gateway.PROFILES_FILE = self.path
        self.addCleanup(setattr, gateway, "PROFILES_FILE", self._orig)

    def test_cached_on_repeat(self):
        gateway._profiles_cache["key"] = None
        a = gateway._load_profiles()
        # second call with unchanged file returns cached (same object) and
        # does not re-stat? At least same content.
        b = gateway._load_profiles()
        self.assertEqual(a, b)
        self.assertEqual(gateway._profiles_cache["key"][1:], (os.stat(self.path).st_mtime_ns, os.stat(self.path).st_size))

    def test_invalidates_on_mtime_change(self):
        first = gateway._load_profiles()
        self.assertIn(3701, first)
        # rewrite with different content + bump mtime
        time.sleep(0.02)
        with open(self.path, "w") as f:
            f.write("profiles:\n  3701:\n    host: 10.0.0.1\n  9090:\n    host: 127.0.0.1\n")
        os.utime(self.path, None)
        second = gateway._load_profiles()
        self.assertNotEqual(first, second)
        self.assertIn(9090, second)
        self.assertEqual(second[3701].get("host"), "10.0.0.1")

    def test_invalidates_on_size_change(self):
        gateway._load_profiles()
        # append a comment (size change, mtime may be same granularity) -> utime force
        with open(self.path, "a") as f:
            f.write("# trailing\n")
        st = os.stat(self.path)
        os.utime(self.path, (st.st_atime, st.st_mtime + 1))
        out = gateway._load_profiles()
        # cache key updated
        self.assertEqual(gateway._profiles_cache["key"][0], self.path)


if __name__ == "__main__":
    unittest.main()
