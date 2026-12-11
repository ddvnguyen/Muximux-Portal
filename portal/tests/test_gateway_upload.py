"""M-834: portal-gw must forward uploads with the client Content-Length intact
and evict poisoned pooled connections after a body-forward failure."""
import asyncio
import importlib.machinery
import importlib.util
import os
import socket
import sys
import time
import unittest
from pathlib import Path

os.environ.setdefault("PORTAL_PUBLIC_HOST", "portal.example.com")
os.environ.setdefault("PORTAL_TAILNET_HOST", "tailnet-host.example.ts.net")

loader = importlib.machinery.SourceFileLoader(
    "portal_gw_upload", str(Path(__file__).resolve().parents[1] / "bin/portal-gw"))
gateway = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
args = sys.argv
try:
    sys.argv = ["portal-gw"]
    loader.exec_module(gateway)
finally:
    sys.argv = args

import aiohttp
from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class GatewayUpload(unittest.TestCase):
    async def _stack(self, fail_after=None):
        state = {"requests": [], "fail_after": fail_after}

        async def stub(request):
            if request.headers.get("Upgrade", "").lower() == "websocket":
                ws = web.WebSocketResponse()
                await ws.prepare(request)
                async for msg in ws:
                    if msg.type == web.WSMsgType.TEXT:
                        await ws.send_str(msg.data)
                    elif msg.type == web.WSMsgType.BINARY:
                        await ws.send_bytes(msg.data)
                await ws.close()
                return ws
            received = b""
            is_upload = "upload" in request.path
            try:
                async for chunk in request.content.iter_chunked(65536):
                    received += chunk
                    if (is_upload and state["fail_after"] is not None
                            and len(received) >= state["fail_after"]):
                        request.transport.close()
                        return
            except Exception:
                pass
            state["requests"].append({
                "method": request.method,
                "headers": {k.lower(): v for k, v in request.headers.items()},
                "body": received,
            })
            return web.Response(text='{"ok":true}', content_type="application/json")

        stub_app = web.Application()
        stub_app.router.add_route("*", "/{tail:.*}", stub)
        runner = web.AppRunner(stub_app)
        await runner.setup()
        port = _free_port()
        port2 = _free_port()
        await web.TCPSite(runner, "127.0.0.1", port).start()
        await web.TCPSite(runner, "127.0.0.1", port2).start()

        saved = (gateway.port_profile, dict(gateway._cache))
        gateway.port_profile = lambda p: {"host": "127.0.0.1"}
        gateway._cache.update(t=time.time() + 3600, allow={port, port2})

        app = web.Application(client_max_size=1024 * 1024)
        app["sess"] = ClientSession(auto_decompress=True)
        app["sess_lo"] = ClientSession(
            auto_decompress=True,
            connector=aiohttp.TCPConnector(limit=50, limit_per_host=20,
                                         local_addr=("127.0.0.1", 0)))
        app.router.add_route("*", "/p/{port:\\d+}/{rest:.*}", gateway.gw)
        client = TestClient(TestServer(app), cookie_jar=aiohttp.CookieJar(unsafe=True))
        await client.start_server()

        async def close():
            await client.close()
            await app["sess"].close()
            await app["sess_lo"].close()
            await runner.cleanup()
            gateway.port_profile = saved[0]
            gateway._cache.clear()
            gateway._cache.update(saved[1])

        return client, close, state, port, port2, app

    def test_fixed_length_upload_keeps_content_length(self):
        async def go():
            client, close, state, port, port2, app = await self._stack()
            try:
                body = b"x" * (200 * 1024)
                async with client.post(
                        f"/p/{port}/api/session/uploadFileBinary?sessionId=probe",
                        data=body,
                        headers={"Content-Type": "application/octet-stream",
                                 "Origin": "http://portal.example.com"}) as r:
                    self.assertEqual(r.status, 200)
                self.assertEqual(len(state["requests"]), 1)
                req = state["requests"][0]
                self.assertEqual(req["headers"].get("content-length"), str(len(body)))
                self.assertNotIn("transfer-encoding", req["headers"])
                self.assertEqual(req["body"], body)
            finally:
                await close()
        asyncio.run(go())

    def test_chunked_upload_still_forwards(self):
        async def go():
            client, close, state, port, port2, app = await self._stack()
            try:
                body = b"y" * 1000
                async with client.post(
                        f"/p/{port}/api/session/uploadFileBinary?sessionId=probe",
                        data=body,
                        headers={"Content-Type": "application/octet-stream",
                                 "Origin": "http://portal.example.com"},
                        chunked=True) as r:
                    self.assertEqual(r.status, 200)
                self.assertEqual(len(state["requests"]), 1)
                self.assertEqual(state["requests"][0]["body"], body)
            finally:
                await close()
        asyncio.run(go())

    def test_failed_body_write_returns_502_and_evicts(self):
        async def go():
            client, close, state, port, port2, app = await self._stack(fail_after=4096)
            try:
                # prime 2+ concurrent GETs on port -> extra idle pooled conns
                async def _get(p):
                    async with client.get(f"/p/{p}/",
                                         headers={"Origin": "http://portal.example.com"}) as r:
                        await r.read()
                        return r.status
                await asyncio.gather(_get(port), _get(port), _get(port))
                # prime an idle pooled connection on a second port
                await _get(port2)

                # active WebSocket on port that must survive eviction
                ws = await client.ws_connect(f"/p/{port}/wsecho")
                await ws.send_str("ping-before")
                msg = await ws.receive(timeout=5)
                self.assertEqual(msg.data, "ping-before")

                # sanity: priming left idle pooled connections on port
                before_idle = sum(
                    len(q) for key, q in app["sess"].connector._conns.items()
                    if getattr(key, "host", None) == "127.0.0.1"
                    and getattr(key, "port", None) == port)
                self.assertGreaterEqual(before_idle, 1)

                # failing upload
                body = b"z" * (20 * 1024)
                async with client.post(
                        f"/p/{port}/api/session/uploadFileBinary?sessionId=probe",
                        data=body,
                        headers={"Content-Type": "application/octet-stream",
                                 "Origin": "http://portal.example.com"}) as r:
                    self.assertEqual(r.status, 502)

                conn = app["sess"].connector
                # port has no idle entries left
                port_idle = 0
                for key, q in conn._conns.items():
                    if getattr(key, "host", None) == "127.0.0.1" and getattr(key, "port", None) == port:
                        port_idle += len(q)
                self.assertEqual(port_idle, 0)

                # second port keeps its pooled connection
                port2_idle = 0
                for key, q in conn._conns.items():
                    if getattr(key, "host", None) == "127.0.0.1" and getattr(key, "port", None) == port2:
                        port2_idle += len(q)
                self.assertGreaterEqual(port2_idle, 1)

                # next GET on port succeeds (fresh connection)
                async with client.get(f"/p/{port}/",
                                     headers={"Origin": "http://portal.example.com"}) as r:
                    self.assertEqual(r.status, 200)

                # active WebSocket still echoes
                await ws.send_str("ping-after")
                msg = await ws.receive(timeout=5)
                self.assertEqual(msg.data, "ping-after")
                await ws.close()
            finally:
                await close()
        asyncio.run(go())


if __name__ == "__main__":
    unittest.main()
