#!/usr/bin/python3
"""M-702: a just-opened leased port must work on the FIRST gateway request.

The gateway caches its allowlist for CACHE_SECONDS. POST /ports/v1/open can
add a lease after that snapshot was taken, so the iframe's first load 403s
until the snapshot expires. On a cache miss the gateway now forces one
rate-limited refresh before refusing; the deny list still wins.

All registry/lease endpoints are faked here: no network, no live config.
Run: cd portal && python3 -m unittest tests.test_gateway_cache_refresh -v
"""
import asyncio
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from multidict import CIMultiDict

loader = importlib.machinery.SourceFileLoader(
    "portal_gw_cache_refresh", str(Path(__file__).resolve().parents[1] / "bin/portal-gw"))
gateway = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
_saved_argv = sys.argv
try:
    sys.argv = ["portal-gw"]
    loader.exec_module(gateway)
finally:
    sys.argv = _saved_argv

TMP_BASE = os.environ.get("PORTS_TEST_TMP", "/mnt/workspace/tmp")
NEW_PORT = 45678
DENIED_PORT = 45679
LATE_PORT = 45680


class FakeHeaders(dict):
    """Just enough of aiohttp's header mapping for the gateway handlers."""

    def get(self, key, default=None):
        return dict.get(self, key, default)


class FakeRequest:
    def __init__(self, port, rest=""):
        self.match_info = {"port": str(port), "rest": rest}
        self.query_string = ""
        self.query = {}
        self.method = "GET"
        self.remote = "127.0.0.1"
        self.headers = FakeHeaders()
        self.app = {"sess": None, "sess_lo": None}
        self.can_read_body = False


class FakeUpstream:
    status = 200
    headers = CIMultiDict({"Content-Type": "text/plain"})

    async def read(self):
        return b"upstream"

    @property
    def content(self):
        return self

    async def iter_chunked(self, size):
        yield b"upstream"


class FakeContext:
    def __init__(self, response):
        self.response = response

    async def __aenter__(self):
        return self.response

    async def __aexit__(self, *exc):
        return False


class FakeProxySession:
    """Stands in for the pooled aiohttp session used by gw()."""

    def request(self, method, url, **kwargs):
        return FakeContext(FakeUpstream())


class FakeIconSession:
    """Stands in for the session used by favicon(): page then icon."""

    def get(self, url, **kwargs):
        if url.endswith("/favicon.ico"):
            response = FakeUpstream()
            response.headers = CIMultiDict({"Content-Type": "image/x-icon"})
            response.read = lambda: _as_async(b"ICON")
        else:
            response = FakeUpstream()
            response.headers = CIMultiDict({"Content-Type": "text/html"})
            response.read = lambda: _as_async(b"<html><head></head></html>")
        return FakeContext(response)


async def _as_async(value):
    return value


class FakeStreamResponse:
    """Records the status gw() would send, without needing a real writer."""

    def __init__(self, status=200, headers=None):
        self.status = status
        self.headers = CIMultiDict(headers or {})

    async def prepare(self, request):
        pass

    async def write(self, chunk):
        pass


_UNSET = object()


class GatewayCacheRefresh(unittest.TestCase):
    def _patch(self, obj, name, value=_UNSET, **kwargs):
        p = (patch.object(obj, name, **kwargs) if value is _UNSET
             else patch.object(obj, name, value, **kwargs))
        p.start()
        self.addCleanup(p.stop)

    def setUp(self):
        os.makedirs(TMP_BASE, exist_ok=True)
        self.tmp = tempfile.mkdtemp(prefix="m702-gw-", dir=TMP_BASE)
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.deny_file = os.path.join(self.tmp, "ports-deny.yaml")
        self._write_deny([])
        self.registry_ports = []
        self.registry_fetches = 0

        self._patch(gateway, "DENY_FILE", self.deny_file)
        self._patch(gateway, "CACHE_SECONDS", 60)  # only force can refresh
        self._patch(gateway, "FORCED_REFRESH_MIN", 1.0)
        self._patch(gateway.urllib.request, "urlopen",
                    side_effect=self._endpoint)
        gateway._favicon_cache.clear()
        gateway._forced_refresh.clear()
        gateway._forced_refresh_burst.clear()
        gateway._cache.update(t=0.0, allow=set(gateway.FALLBACK_PORTS))
        self.addCleanup(gateway._favicon_cache.clear)
        self.addCleanup(gateway._forced_refresh.clear)
        self.addCleanup(gateway._forced_refresh_burst.clear)

    def _write_deny(self, ports):
        with open(self.deny_file, "w") as f:
            f.write("version: 1\ndeny:\n")
            for port in ports:
                f.write(f"  - port: {port}\n")

    def _endpoint(self, url, **kwargs):
        if url == gateway.REGISTRY_URL:
            self.registry_fetches += 1
            body = {"entries": [{"port": p} for p in self.registry_ports]}
        elif url == gateway.LEASES_URL:
            body = {"leases": []}
        else:
            raise AssertionError(f"unexpected endpoint {url}")
        return io.BytesIO(json.dumps(body).encode())

    def _seed_snapshot_without(self, port):
        """A fresh 5s-style snapshot that does NOT yet contain `port`."""
        self.assertNotIn(port, gateway.allowed_ports())
        return self.registry_fetches

    def test_new_leased_port_is_served_on_first_gateway_request(self):
        before = self._seed_snapshot_without(NEW_PORT)
        self.registry_ports = [NEW_PORT]  # POST /ports/v1/open, no reload

        with patch.object(gateway, "_load_profiles", return_value={}), \
             patch.object(gateway, "port_session", return_value=FakeProxySession()), \
             patch.object(gateway.web, "StreamResponse", FakeStreamResponse):
            response = asyncio.run(gateway.gw(FakeRequest(NEW_PORT)))

        self.assertEqual(response.status, 200)
        self.assertEqual(self.registry_fetches - before, 1)  # exactly one forced refresh

    def test_new_leased_favicon_is_served_on_first_request(self):
        before = self._seed_snapshot_without(NEW_PORT)
        self.registry_ports = [NEW_PORT]

        with patch.object(gateway, "favicon_candidates",
                          return_value=["http://127.0.0.1:%d/favicon.ico" % NEW_PORT]), \
             patch.object(gateway, "content_type_for", return_value="image/x-icon"), \
             patch.object(gateway, "port_session", return_value=FakeIconSession()):
            response = asyncio.run(gateway.favicon(FakeRequest(NEW_PORT)))

        self.assertEqual(response.status, 200)
        self.assertEqual(response.body, b"ICON")
        self.assertEqual(self.registry_fetches - before, 1)

    def test_denied_port_stays_403_after_forced_refresh(self):
        self._write_deny([DENIED_PORT])
        before = self._seed_snapshot_without(DENIED_PORT)
        self.registry_ports = [DENIED_PORT]

        response = asyncio.run(gateway.gw(FakeRequest(DENIED_PORT)))
        self.assertEqual(response.status, 403)
        favicon_response = asyncio.run(gateway.favicon(FakeRequest(DENIED_PORT)))
        self.assertEqual(favicon_response.status, 403)
        self.assertFalse(gateway.port_allowed(DENIED_PORT))
        self.assertEqual(self.registry_fetches - before, 1)  # refreshed, still denied

    def test_forced_refresh_is_rate_limited(self):
        before = self._seed_snapshot_without(NEW_PORT)
        for _ in range(20):
            self.assertFalse(gateway.port_allowed(NEW_PORT))
        self.assertEqual(self.registry_fetches - before, 1)

        # One refresh is allowed once the window has elapsed.
        gateway._forced_refresh[NEW_PORT] = time.time() - 2
        self.assertFalse(gateway.port_allowed(NEW_PORT))
        self.assertEqual(self.registry_fetches - before, 2)

    def test_second_port_gets_its_own_refresh_in_the_same_window(self):
        # A denied/other port must not consume the refresh window of a port
        # that has just been opened.
        self._seed_snapshot_without(DENIED_PORT)
        self.assertFalse(gateway.port_allowed(DENIED_PORT))
        before = self.registry_fetches
        self.registry_ports = [NEW_PORT]
        self.assertTrue(gateway.port_allowed(NEW_PORT))
        self.assertEqual(self.registry_fetches - before, 1)

    def test_many_unknown_ports_capped_by_global_burst(self):
        # 50 distinct unknown ports must not cause 50 blocking registry+lease
        # fetches: the global bucket admits at most FORCED_REFRESH_GLOBAL_MAX
        # in one window; the rest answer from the cached snapshot. A wide
        # test window removes wall-clock flakiness from the assertion.
        self._patch(gateway, "FORCED_REFRESH_WINDOW", 100)
        before = self._seed_snapshot_without(NEW_PORT)
        for port in range(46000, 46050):
            self.assertFalse(gateway.port_allowed(port))
        fetches = self.registry_fetches - before
        self.assertGreaterEqual(fetches, 1)
        self.assertLessEqual(fetches, gateway.FORCED_REFRESH_GLOBAL_MAX)

    def test_saturated_global_burst_makes_no_fetch(self):
        before = self._seed_snapshot_without(NEW_PORT)
        self.registry_ports = [NEW_PORT]  # the lease now exists
        gateway._forced_refresh_burst.extend(
            [time.time()] * gateway.FORCED_REFRESH_GLOBAL_MAX)
        self.assertFalse(gateway.port_allowed(NEW_PORT))
        self.assertEqual(self.registry_fetches - before, 0)

    def test_new_port_refreshes_after_global_burst_window_elapses(self):
        before = self._seed_snapshot_without(NEW_PORT)
        for port in range(46000, 46000 + gateway.FORCED_REFRESH_GLOBAL_MAX + 2):
            self.assertFalse(gateway.port_allowed(port))
        saturated = self.registry_fetches
        self.assertEqual(saturated - before, gateway.FORCED_REFRESH_GLOBAL_MAX)

        self.registry_ports = [LATE_PORT]
        # Roll the rolling window forward without sleeping.
        gateway._forced_refresh_burst[:] = [
            t - gateway.FORCED_REFRESH_WINDOW - 1
            for t in gateway._forced_refresh_burst]
        with patch.object(gateway, "_load_profiles", return_value={}), \
             patch.object(gateway, "port_session", return_value=FakeProxySession()), \
             patch.object(gateway.web, "StreamResponse", FakeStreamResponse):
            response = asyncio.run(gateway.gw(FakeRequest(LATE_PORT)))
        self.assertEqual(response.status, 200)
        self.assertEqual(self.registry_fetches - saturated, 1)

    def test_denied_port_stays_403_with_saturated_global_burst(self):
        self._write_deny([DENIED_PORT])
        before = self._seed_snapshot_without(DENIED_PORT)
        self.registry_ports = [DENIED_PORT]
        gateway._forced_refresh_burst.extend(
            [time.time()] * gateway.FORCED_REFRESH_GLOBAL_MAX)
        self.assertFalse(gateway.port_allowed(DENIED_PORT))
        self.assertEqual(self.registry_fetches - before, 0)

    def test_unreadable_deny_list_keeps_fail_closed_after_forced_refresh(self):
        self._seed_snapshot_without(NEW_PORT)
        self.registry_ports = [NEW_PORT]
        with patch.object(gateway, "_load_deny", return_value=None):
            self.assertFalse(gateway.port_allowed(NEW_PORT))
        self.assertEqual(gateway.allowed_ports(), set(gateway.FALLBACK_PORTS))


if __name__ == "__main__":
    unittest.main()
