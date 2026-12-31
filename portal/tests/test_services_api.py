"""Unit and integration tests for serviceslib and services-api (M-839)."""

import importlib.machinery
import importlib.util
import json
import os
import socket
import sys
import tempfile
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest

PORTAL_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(PORTAL_DIR, "lib"))
import serviceslib  # noqa: E402


def _load_services_api(tmp_dir: str, caddy_admin_url: str):
    os.environ["PORTAL_CONFIG_DIR"] = tmp_dir
    os.environ["SERVICES_STORE_PATH"] = os.path.join(tmp_dir, "services.json")
    os.environ["SERVICES_TOKEN_FILE"] = os.path.join(tmp_dir, ".services.token")
    os.environ["SERVICES_CADDY_JSON"] = os.path.join(tmp_dir, "caddy.json")
    os.environ["SERVICES_SPLIT_DNS_PATH"] = os.path.join(tmp_dir, "split-dns.hosts")
    os.environ["GATEWAY_APPS_PATH"] = os.path.join(tmp_dir, "gateway-apps.json")
    os.environ["CF_DNS_TOKEN_FILE"] = os.path.join(tmp_dir, ".cf-dns-token")
    os.environ["CADDY_ADMIN_URL"] = caddy_admin_url
    path = os.path.join(PORTAL_DIR, "bin", "services-api")
    loader = importlib.machinery.SourceFileLoader("services_api_mod", path)
    spec = importlib.util.spec_from_loader("services_api_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def test_caddy_json_generation_allowlist_and_headers():
    services = [
        serviceslib.validate_service({
            "slug": "cockpit",
            "host": "192.168.7.99",
            "port": 9090,
            "scheme": "https",
            "tls_insecure_skip_verify": True,
            "host_header": "localhost:9090",
        }),
        serviceslib.validate_service({
            "slug": "disabled-svc",
            "host": "192.168.7.99",
            "port": 8080,
            "enabled": False,
        }),
    ]
    cfg = serviceslib.build_caddy_config(services, cloudflare_dns_token_present=True)
    assert cfg["admin"]["listen"] == "127.0.0.1:2019"

    tls_policies = cfg["apps"]["tls"]["automation"]["policies"]
    assert tls_policies[0]["subjects"] == ["*.ddvnguyen.com"]
    assert tls_policies[0]["issuers"][0]["challenges"]["dns"]["provider"]["name"] == "cloudflare"

    routes = cfg["apps"]["http"]["servers"]["portal_http"]["routes"]
    # First route: portal hosts, second: cockpit, last: 404 catch-all
    hosts = [r.get("match", [{}])[0].get("host") for r in routes if r.get("match")]
    assert ["portal.ddvnguyen.com", "portal2.ddvnguyen.com"] in hosts
    assert ["cockpit.ddvnguyen.com"] in hosts
    assert ["disabled-svc.ddvnguyen.com"] not in hosts

    cockpit_route = next(r for r in routes if r.get("match", [{}])[0].get("host") == ["cockpit.ddvnguyen.com"])
    rp = cockpit_route["handle"][0]
    assert rp["upstreams"] == [{"dial": "192.168.7.99:9090"}]
    assert rp["transport"]["tls"]["insecure_skip_verify"] is True
    assert rp["headers"]["request"]["set"]["Host"] == ["localhost:9090"]
    assert "X-Frame-Options" in rp["headers"]["response"]["delete"]
    assert "https://portal.ddvnguyen.com" in rp["headers"]["response"]["set"]["Content-Security-Policy"][0]
    assert "https://code.ddvnguyen.com" in rp["headers"]["response"]["set"]["Content-Security-Policy"][0]

    catch_all = routes[-1]
    assert "match" not in catch_all
    assert catch_all["handle"][0]["handler"] == "static_response"
    assert catch_all["handle"][0]["status_code"] == 404


def test_caddy_json_serves_tailnet_host():
    """M-835: the tailnet vhost must survive caddy.json generation.

    Without it the browser's https://<tailnet_host>/pgw-ping probe gets 404
    "not registered", tailnetOk flips false and every iframe silently stays on
    the Cloudflare path.
    """
    services = [serviceslib.validate_service({"slug": "dsh-x", "host": "192.168.7.99", "port": 3181})]
    cfg = serviceslib.build_caddy_config(
        services,
        tailnet_hosts=["https://cachyos-server-01.zubron-denebola.ts.net/"],
    )
    routes = cfg["apps"]["http"]["servers"]["portal_http"]["routes"]
    portal_route = next(r for r in routes if "portal.ddvnguyen.com" in (r.get("match", [{}])[0].get("host") or []))
    assert "cachyos-server-01.zubron-denebola.ts.net" in portal_route["match"][0]["host"]
    # Same subroutes, so /pgw-ping and /p/<n>/ resolve on the tailnet host too.
    paths = [m["path"] for r in portal_route["handle"][0]["routes"] for m in [r.get("match", [{}])[0]] if "path" in m]
    assert "/pgw-ping" in [p for group in paths for p in group]


def test_caddy_json_labels_serving_path_with_x_via():
    """M-835: every response carries X-Via naming the path it was served over."""
    cfg = serviceslib.build_caddy_config(
        [], tailnet_hosts=["https://cachyos-server-01.zubron-denebola.ts.net"]
    )
    routes = cfg["apps"]["http"]["servers"]["portal_http"]["routes"]
    stamps = [r["handle"][0]["response"]["set"]["X-Via"][0] for r in routes[:4]]
    assert stamps == ["tailnet", "tailnet", "cloudflare", "direct"]
    # tailscale serve terminates TLS and proxies over loopback, so the host
    # match is what actually fires for a tailnet browser.
    assert routes[0]["match"][0]["host"] == ["cachyos-server-01.zubron-denebola.ts.net"]
    assert routes[1]["match"][0]["remote_ip"]["ranges"] == ["100.64.0.0/10", "fd7a:115c:a1e0::/48"]
    assert routes[2]["match"][0]["header"] == {"Cf-Ray": ["*"]}
    assert "match" not in routes[3]
    # Middleware, not replacements: the vhost route below still answers.
    assert all(r["terminal"] is False for r in routes[:4])
    assert routes[4]["match"][0]["host"][0] == "portal.ddvnguyen.com"
    assert "host" not in routes[1]["match"][0]


def test_normalize_host_accepts_url_and_bare_name():
    assert serviceslib.normalize_host("https://cachyos-server-01.zubron-denebola.ts.net/") == (
        "cachyos-server-01.zubron-denebola.ts.net"
    )
    assert serviceslib.normalize_host("CachyOS-Server-01.zubron-denebola.ts.net:443") == (
        "cachyos-server-01.zubron-denebola.ts.net"
    )
    assert serviceslib.normalize_host("") == ""


def test_services_api_regenerates_tailnet_vhost_from_gateway_apps():
    """Regression: a tailnet_host in gateway-apps.json reaches the generated caddy.json."""
    from http.server import BaseHTTPRequestHandler

    class FakeCaddyAdmin(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(200)
            self.end_headers()

    admin_srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeCaddyAdmin)
    threading.Thread(target=admin_srv.serve_forever, daemon=True).start()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            mod = _load_services_api(tmp, f"http://127.0.0.1:{admin_srv.server_address[1]}")
            with open(mod.GATEWAY_APPS_PATH, "w", encoding="utf-8") as f:
                json.dump({"tailnet_host": "https://cachyos-server-01.zubron-denebola.ts.net"}, f)
            mod.apply_downstream([], reload_caddy_live=True)
            generated = json.load(open(mod.CADDY_JSON_PATH, encoding="utf-8"))
        routes = generated["apps"]["http"]["servers"]["portal_http"]["routes"]
        portal_route = next(r for r in routes if "host" in (r.get("match", [{}])[0]))
        hosts = portal_route["match"][0]["host"]
        assert "cachyos-server-01.zubron-denebola.ts.net" in hosts
    finally:
        admin_srv.shutdown()


def test_split_dns_hosts_sync():
    services = [
        serviceslib.validate_service({"slug": "dsh-x", "host": "192.168.7.99", "port": 3181}),
        serviceslib.validate_service({"slug": "off", "host": "192.168.7.99", "port": 9999, "enabled": False}),
    ]
    with tempfile.TemporaryDirectory() as tmp:
        hosts_path = os.path.join(tmp, "split-dns.hosts")
        serviceslib.sync_split_dns_hosts(hosts_path, services)
        content = open(hosts_path).read()
    assert "100.108.233.103 portal.ddvnguyen.com" in content
    assert "100.108.233.103 dsh-x.ddvnguyen.com" in content
    assert "off.ddvnguyen.com" not in content


def test_probe_service_live_and_dead():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        res = serviceslib.probe_service({"host": "127.0.0.1", "port": port}, timeout=1.0)
        assert res["live"] is True
        assert isinstance(res["latency_ms"], float)
        assert res["checked_at"] is not None

    dead_res = serviceslib.probe_service({"host": "127.0.0.1", "port": 1}, timeout=0.5)
    assert dead_res["live"] is False


def test_services_api_crud_and_auth():
    from http.server import BaseHTTPRequestHandler

    reloaded_configs = []

    class FakeCaddyAdmin(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode())
            reloaded_configs.append(body)
            self.send_response(200)
            self.end_headers()

    admin_srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeCaddyAdmin)
    admin_port = admin_srv.server_address[1]
    threading.Thread(target=admin_srv.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        mod = _load_services_api(tmp, f"http://127.0.0.1:{admin_port}")
        serviceslib.save_services(mod.STORE_PATH, [])
        srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.ServicesHandler)
        api_port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{api_port}"
        token = mod.TOKEN

        def req(method, path, body=None, use_auth=True):
            headers = {"Content-Type": "application/json"}
            if use_auth:
                headers["Authorization"] = f"Bearer {token}"
            data = None if body is None else json.dumps(body).encode()
            r = urllib.request.Request(base + path, data=data, method=method, headers=headers)
            try:
                with urllib.request.urlopen(r, timeout=5) as resp:
                    return resp.status, json.loads(resp.read().decode())
            except urllib.error.HTTPError as e:
                return e.code, json.loads(e.read().decode())

        try:
            # Unauthorized POST fails with 401
            code, _ = req("POST", "/api/services", {"slug": "app1", "host": "127.0.0.1", "port": admin_port}, use_auth=False)
            assert code == 401

            # Create
            code, created = req("POST", "/api/services", {
                "slug": "app1",
                "title": "App 1",
                "host": "127.0.0.1",
                "port": admin_port,
            })
            assert code == 201
            assert created["live"] is True
            assert created["url"] == "https://app1.ddvnguyen.com/"
            assert len(reloaded_configs) == 1

            # Duplicate returns 409
            code, _ = req("POST", "/api/services", {"slug": "app1", "host": "127.0.0.1", "port": admin_port})
            assert code == 409

            # List returns app1
            code, listed = req("GET", "/api/services", use_auth=False)
            assert code == 200
            assert len(listed["services"]) == 1
            assert listed["services"][0]["slug"] == "app1"

            # Update
            code, updated = req("PUT", "/api/services/app1", {
                "title": "App 1 Updated",
                "host": "127.0.0.1",
                "port": admin_port,
            })
            assert code == 200
            assert updated["title"] == "App 1 Updated"
            assert os.path.exists(mod.STORE_PATH + ".bak")

            # Split-DNS hosts synced
            assert "100.108.233.103 app1.ddvnguyen.com" in open(mod.SPLIT_DNS_PATH).read()

            # Delete
            code, deleted = req("DELETE", "/api/services/app1")
            assert code == 200
            assert deleted["deleted"] == "app1"
            assert "app1.ddvnguyen.com" not in open(mod.SPLIT_DNS_PATH).read()
        finally:
            srv.shutdown()
            admin_srv.shutdown()


def test_muximux_sync_native_mode():
    from http.server import BaseHTTPRequestHandler

    class FakeServicesAPI(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            payload = json.dumps({
                "services": [
                    {"slug": "dsh-x", "title": "DSH-X", "group": "DSH", "path": "/", "enabled": True},
                    {"slug": "bili", "title": "Bili", "group": "DSH", "path": "/__bili/?embed=1", "enabled": True},
                    {"slug": "hidden", "title": "Hidden", "group": "DSH", "path": "/", "enabled": False},
                ]
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeServicesAPI)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        sync_path = os.path.join(PORTAL_DIR, "bin", "portal-muximux-sync")
        loader = importlib.machinery.SourceFileLoader("portal_muximux_sync_mod", sync_path)
        spec = importlib.util.spec_from_loader("portal_muximux_sync_mod", loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        apps = mod.desired_native(services_api=f"http://127.0.0.1:{port}", base_domain="ddvnguyen.com")
    finally:
        srv.shutdown()

    by_name = {a["name"]: a for a in apps}
    assert by_name["DSH-X"]["url"] == "https://dsh-x.ddvnguyen.com/"
    assert by_name["DSH-X"]["proxy"] is False
    assert by_name["DSH-X"]["open_mode"] == "iframe"
    assert by_name["Bili"]["url"] == "https://bili.ddvnguyen.com/__bili/?embed=1"
    assert "Hidden" not in by_name
    assert by_name["Ports"]["url"] == "/ports/"


@pytest.mark.parametrize("slug", ["portal", "portal2", "code", "incus", "oauth", "duc-feed-backend", "chat", "atlas"])
def test_reserved_slugs_rejected(slug):
    """External hostnames managed elsewhere must not be registerable as services."""
    with pytest.raises(serviceslib.ServiceError, match="reserved"):
        serviceslib.validate_service({"slug": slug, "host": "192.168.7.99", "port": 8080})


@pytest.mark.parametrize("slug", ["multica", "opencode", "grafana", "freebuff", "server"])
def test_canonical_slugs_accepted(slug):
    """Canonical portal slugs are now first-class services (M-849)."""
    svc = serviceslib.validate_service({"slug": slug, "host": "192.168.7.99", "port": 8080})
    assert svc["slug"] == slug
    assert svc["caddy_managed"] is True
    assert svc["public_host"] is None


def test_public_host_field():
    """public_host overrides the slug-based hostname (M-849)."""
    svc = serviceslib.validate_service({
        "slug": "test",
        "host": "127.0.0.1",
        "port": 8080,
        "public_host": "custom.ddvnguyen.com",
    })
    assert svc["public_host"] == "custom.ddvnguyen.com"

    svc2 = serviceslib.validate_service({"slug": "test2", "host": "127.0.0.1", "port": 8080})
    assert svc2["public_host"] is None


def test_caddy_managed_field():
    """caddy_managed controls Caddy/Split-DNS inclusion (M-849)."""
    svc = serviceslib.validate_service({
        "slug": "test",
        "host": "127.0.0.1",
        "port": 8080,
        "caddy_managed": False,
    })
    assert svc["caddy_managed"] is False

    svc2 = serviceslib.validate_service({"slug": "test2", "host": "127.0.0.1", "port": 8080})
    assert svc2["caddy_managed"] is True


def test_caddy_managed_false_excluded_from_config():
    """Services with caddy_managed=False are excluded from Caddy/Split-DNS (M-849)."""
    services = [
        serviceslib.validate_service({
            "slug": "managed",
            "host": "192.168.7.99",
            "port": 8080,
        }),
        serviceslib.validate_service({
            "slug": "external",
            "host": "192.168.7.99",
            "port": 9090,
            "caddy_managed": False,
        }),
    ]
    cfg = serviceslib.build_caddy_config(services, cloudflare_dns_token_present=True)
    routes = cfg["apps"]["http"]["servers"]["portal_http"]["routes"]
    hosts = [r.get("match", [{}])[0].get("host") for r in routes if r.get("match")]

    # managed service appears
    assert ["managed.ddvnguyen.com"] in hosts
    # external service does not
    assert ["external.ddvnguyen.com"] not in hosts

    # Split-DNS also excludes caddy_managed=False
    dns_content = serviceslib.build_split_dns_hosts(services)
    assert "managed.ddvnguyen.com" in dns_content
    assert "external.ddvnguyen.com" not in dns_content


def test_public_host_in_caddy_and_split_dns():
    """public_host is used in Caddy routes and Split-DNS instead of slug (M-849)."""
    services = [
        serviceslib.validate_service({
            "slug": "myservice",
            "host": "192.168.7.99",
            "port": 8080,
            "public_host": "custom.ddvnguyen.com",
        }),
    ]
    cfg = serviceslib.build_caddy_config(services, cloudflare_dns_token_present=True)
    routes = cfg["apps"]["http"]["servers"]["portal_http"]["routes"]
    hosts = [r.get("match", [{}])[0].get("host") for r in routes if r.get("match")]

    # custom hostname appears, slug-based does not
    assert ["custom.ddvnguyen.com"] in hosts
    assert ["myservice.ddvnguyen.com"] not in hosts

    # Split-DNS also uses public_host
    dns_content = serviceslib.build_split_dns_hosts(services)
    assert "custom.ddvnguyen.com" in dns_content
    assert "myservice.ddvnguyen.com" not in dns_content


def test_services_api_rollback_on_caddy_failure():
    from http.server import BaseHTTPRequestHandler

    class FailingCaddyAdmin(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            self.send_response(500)
            self.end_headers()

    admin_srv = ThreadingHTTPServer(("127.0.0.1", 0), FailingCaddyAdmin)
    admin_port = admin_srv.server_address[1]
    threading.Thread(target=admin_srv.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        mod = _load_services_api(tmp, f"http://127.0.0.1:{admin_port}")
        initial = [serviceslib.validate_service({"slug": "existing", "host": "127.0.0.1", "port": admin_port})]
        serviceslib.save_services(mod.STORE_PATH, initial)
        mod.apply_downstream(initial, reload_caddy_live=False)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.ServicesHandler)
        api_port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            body = json.dumps({"slug": "new-app", "host": "127.0.0.1", "port": admin_port}).encode()
            r = urllib.request.Request(
                f"http://127.0.0.1:{api_port}/api/services",
                data=body,
                method="POST",
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {mod.TOKEN}"},
            )
            with pytest.raises(urllib.error.HTTPError) as exc:
                urllib.request.urlopen(r, timeout=5)
            assert exc.value.code == 502

            saved = serviceslib.load_services(mod.STORE_PATH)
            assert [s["slug"] for s in saved] == ["existing"]
            assert "new-app.ddvnguyen.com" not in open(mod.SPLIT_DNS_PATH).read()
            assert "new-app.ddvnguyen.com" not in open(mod.CADDY_JSON_PATH).read()
        finally:
            srv.shutdown()
            admin_srv.shutdown()


def test_public_host_url_value_normalized_in_caddy_routes():
    """URL-valued public_host is normalized to bare host in Caddy match.host (M-849)."""
    services = [
        serviceslib.validate_service({
            "slug": "urlsvc",
            "host": "192.168.7.99",
            "port": 8080,
            "public_host": "https://custom.ddvnguyen.com/path",
        }),
    ]
    cfg = serviceslib.build_caddy_config(services, cloudflare_dns_token_present=True)
    routes = cfg["apps"]["http"]["servers"]["portal_http"]["routes"]
    hosts = [r.get("match", [{}])[0].get("host") for r in routes if r.get("match")]
    # URL is normalized to bare hostname — no scheme or path leaks into match.host
    assert ["custom.ddvnguyen.com"] in hosts
    assert not any("https://" in (h or [""])[0] for h in hosts)
    assert not any("/path" in (h or [""])[0] for h in hosts)


def test_public_host_url_value_normalized_in_split_dns():
    """URL-valued public_host is normalized to bare host in split-dns hosts (M-849)."""
    services = [
        serviceslib.validate_service({
            "slug": "urlsvc2",
            "host": "192.168.7.99",
            "port": 8080,
            "public_host": "https://custom2.ddvnguyen.com:8443/path",
        }),
    ]
    dns_content = serviceslib.build_split_dns_hosts(services)
    # Normalized bare host appears; raw URL does not
    assert "custom2.ddvnguyen.com" in dns_content
    assert "https://" not in dns_content
    assert ":8443" not in dns_content


def test_enrich_service_uses_public_host_url(tmp_path):
    """_enrich_service builds url from public_host when set (M-849)."""
    os.environ["PORTAL_CONFIG_DIR"] = str(tmp_path)
    os.environ["SERVICES_STORE_PATH"] = os.path.join(str(tmp_path), "services.json")
    os.environ["SERVICES_TOKEN_FILE"] = os.path.join(str(tmp_path), ".services.token")
    os.environ["SERVICES_CADDY_JSON"] = os.path.join(str(tmp_path), "caddy.json")
    os.environ["SERVICES_SPLIT_DNS_PATH"] = os.path.join(str(tmp_path), "split-dns.hosts")
    os.environ["GATEWAY_APPS_PATH"] = os.path.join(str(tmp_path), "gateway-apps.json")
    os.environ["CF_DNS_TOKEN_FILE"] = os.path.join(str(tmp_path), ".cf-dns-token")
    os.environ["CADDY_ADMIN_URL"] = "http://127.0.0.1:1"  # dummy
    path = os.path.join(PORTAL_DIR, "bin", "services-api")
    loader = importlib.machinery.SourceFileLoader("services_api_enrich", path)
    spec = importlib.util.spec_from_loader("services_api_enrich", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)

    # bare hostname
    svc = {"slug": "testsvc", "host": "127.0.0.1", "port": 8080,
           "public_host": "myapp.ddvnguyen.com", "path": "/app"}
    out = mod._enrich_service(svc)
    assert out["url"] == "https://myapp.ddvnguyen.com/app"

    # full URL with https scheme
    svc2 = {"slug": "testsvc2", "host": "127.0.0.1", "port": 8080,
            "public_host": "https://myapp2.ddvnguyen.com", "path": "/"}
    out2 = mod._enrich_service(svc2)
    assert out2["url"] == "https://myapp2.ddvnguyen.com/"

    # full URL with http scheme
    svc3 = {"slug": "testsvc3", "host": "127.0.0.1", "port": 8080,
            "public_host": "http://myapp3.ddvnguyen.com"}
    out3 = mod._enrich_service(svc3)
    assert out3["url"] == "http://myapp3.ddvnguyen.com/"

    # no public_host — falls back to slug
    svc4 = {"slug": "testsvc4", "host": "127.0.0.1", "port": 8080}
    out4 = mod._enrich_service(svc4)
    assert "testsvc4.ddvnguyen.com" in out4["url"]


def _patch_probe(monkeypatch, mod, fake_probe):
    """Make the module probe through fake_probe (serviceslib is imported by ref)."""
    monkeypatch.setattr(serviceslib, "probe_service", fake_probe)


def _sequence_probe(sequence):
    """Probe fake that pops the next live flag from `sequence`."""

    def fake(svc, timeout=2.0):
        live = sequence.pop(0)
        return {"live": live, "latency_ms": 1.0 if live else None,
                "checked_at": "2026-12-29T00:00:01Z"}

    return fake


def test_probe_down_since_preserves_first_failure_and_clears(tmp_path, monkeypatch):
    """M-1156: down_since keeps the FIRST failure time across repeated probes."""
    mod = _load_services_api(str(tmp_path), "http://127.0.0.1:1")
    svc = serviceslib.validate_service({"slug": "flaky", "host": "127.0.0.1", "port": 8080})
    sequence = [False, False, True]

    def fake_probe(s, timeout=2.0):
        live = sequence.pop(0)
        stamp = "2026-12-29T00:00:02Z" if not live else "2026-12-29T00:00:03Z"
        return {"live": live, "latency_ms": 1.0 if live else None, "checked_at": stamp}

    _patch_probe(monkeypatch, mod, fake_probe)

    first = mod._probe_one(svc)
    assert first["down_since"] == "2026-12-29T00:00:02Z"
    second = mod._probe_one(svc)
    assert second["down_since"] == "2026-12-29T00:00:02Z"
    recovered = mod._probe_one(svc)
    assert recovered["live"] is True
    assert recovered["down_since"] is None


def test_probe_disabled_service_has_no_down_since(tmp_path):
    """M-1156: disabled entries are not health-checked."""
    mod = _load_services_api(str(tmp_path), "http://127.0.0.1:1")
    svc = serviceslib.validate_service({"slug": "off", "host": "127.0.0.1", "port": 8080,
                                       "enabled": False})
    assert mod._probe_one(svc) == {
        "live": False, "latency_ms": None, "checked_at": None, "down_since": None,
    }


def test_probe_all_once_propagates_down_since(tmp_path, monkeypatch):
    """M-1156: the background loop keeps down_since between refreshes."""
    mod = _load_services_api(str(tmp_path), "http://127.0.0.1:1")
    svc = serviceslib.validate_service({"slug": "flaky", "host": "127.0.0.1", "port": 8080})
    serviceslib.save_services(mod.STORE_PATH, [svc])
    sequence = [False, True]

    def fake_probe(s, timeout=2.0):
        live = sequence.pop(0)
        return {"live": live, "latency_ms": 1.0 if live else None,
                "checked_at": "2026-12-29T00:00:02Z"}

    _patch_probe(monkeypatch, mod, fake_probe)
    mod._probe_all_once()
    assert mod._probes["flaky"]["down_since"] == "2026-12-29T00:00:02Z"

    sequence[:] = [True]
    mod._probe_all_once()
    assert mod._probes["flaky"]["live"] is True
    assert mod._probes["flaky"]["down_since"] is None


def test_commit_update_rolls_back_store_when_caddy_reload_fails():
    """M-1156: a failed Caddy reload must not leave the new service in the store."""
    from http.server import BaseHTTPRequestHandler

    class FailingCaddyAdmin(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            self.send_response(500)
            self.end_headers()

    admin_srv = ThreadingHTTPServer(("127.0.0.1", 0), FailingCaddyAdmin)
    admin_port = admin_srv.server_address[1]
    threading.Thread(target=admin_srv.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        mod = _load_services_api(tmp, f"http://127.0.0.1:{admin_port}")
        initial = [serviceslib.validate_service({"slug": "existing", "host": "127.0.0.1",
                                                "port": admin_port})]
        serviceslib.save_services(mod.STORE_PATH, initial)
        srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.ServicesHandler)
        api_port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            body = json.dumps({"slug": "new-app", "host": "127.0.0.1",
                               "port": admin_port,
                               "level": "tab", "pinned": True, "kind": "page"}).encode()
            r = urllib.request.Request(
                f"http://127.0.0.1:{api_port}/api/services",
                data=body, method="POST",
                headers={"Content-Type": "application/json",
                         "Authorization": f"Bearer {mod.TOKEN}"},
            )
            with pytest.raises(urllib.error.HTTPError) as exc:
                urllib.request.urlopen(r, timeout=5)
            assert exc.value.code == 502

            saved = serviceslib.load_services(mod.STORE_PATH)
            assert [s["slug"] for s in saved] == ["existing"]
            cfg = json.loads(open(mod.CADDY_JSON_PATH).read())
            hosts = []
            for server in cfg["apps"]["http"]["servers"].values():
                for route in server["routes"]:
                    for m in route.get("match", []):
                        hosts.extend(m.get("host", []))
            assert "new-app.ddvnguyen.com" not in hosts
        finally:
            srv.shutdown()
            admin_srv.shutdown()


def test_post_returns_catalog_metadata_and_down_since():
    """M-1156: POST returns level/pinned/kind and down_since for a dead upstream."""
    from http.server import BaseHTTPRequestHandler

    class AdminOk(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            self.send_response(200)
            self.end_headers()

    admin_srv = ThreadingHTTPServer(("127.0.0.1", 0), AdminOk)
    admin_port = admin_srv.server_address[1]
    threading.Thread(target=admin_srv.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        mod = _load_services_api(tmp, f"http://127.0.0.1:{admin_port}")
        serviceslib.save_services(mod.STORE_PATH, [])
        srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.ServicesHandler)
        api_port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            def req(method, path, body):
                r = urllib.request.Request(
                    f"http://127.0.0.1:{api_port}{path}",
                    data=json.dumps(body).encode(), method=method,
                    headers={"Content-Type": "application/json",
                             "Authorization": f"Bearer {mod.TOKEN}"},
                )
                with urllib.request.urlopen(r, timeout=5) as resp:
                    return resp.status, json.loads(resp.read().decode())

            code, created = req("POST", "/api/services", {
                "slug": "codespace", "title": "CodeSpace", "host": "127.0.0.1",
                "port": admin_port, "level": "window", "pinned": True, "kind": "api",
            })
            assert code == 201
            assert created["level"] == "window"
            assert created["pinned"] is True
            assert created["kind"] == "api"
            assert created["live"] is True
            assert created["down_since"] is None

            # A dead upstream reports down_since but never invents one.
            code, dead = req("PUT", "/api/services/codespace", {
                "slug": "codespace", "title": "CodeSpace",
                "host": "127.0.0.1", "port": 1, "level": "window",
                "pinned": True, "kind": "api",
            })
            assert code == 200
            assert dead["live"] is False
            assert dead["down_since"] is not None
            assert dead["level"] == "window" and dead["kind"] == "api"

            # A PUT without the catalog fields keeps the stored values.
            code, kept = req("PUT", "/api/services/codespace", {
                "slug": "codespace", "title": "CodeSpace",
                "host": "127.0.0.1", "port": 1,
            })
            assert code == 200
            assert (kept["level"], kept["pinned"], kept["kind"]) == ("window", True, "api")

            code, listed = req("GET", "/api/services", {})
            assert code == 200
            entry = next(s for s in listed["services"] if s["slug"] == "codespace")
            assert entry["level"] == "window" and entry["pinned"] is True
            assert entry["kind"] == "api" and entry["down_since"] is not None
        finally:
            srv.shutdown()
            admin_srv.shutdown()


def test_desired_native_uses_public_host(monkeypatch):
    """desired_native builds origin from public_host when set (M-849)."""
    os.environ["PORTAL_CONFIG_DIR"] = str(tempfile.gettempdir())
    path = os.path.join(PORTAL_DIR, "bin", "portal-muximux-sync")
    loader = importlib.machinery.SourceFileLoader("muximux_sync_mod", path)
    spec = importlib.util.spec_from_loader("muximux_sync_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)

    # fake services API response with public_host entries
    fake_services = [
        {"slug": "myapp", "title": "MyApp", "path": "/dashboard",
         "public_host": "myapp.ddvnguyen.com", "enabled": True},
        {"slug": "urlsvc", "title": "URLSvc", "path": "/ui",
         "public_host": "https://urlsvc.example.com", "enabled": True},
        {"slug": "slsvc", "title": "SLSvc",
         "enabled": True},  # no public_host — slug fallback
    ]

    def fake_api(base, method, api_path):
        return {"services": fake_services}

    monkeypatch.setattr(mod, "api", fake_api)
    apps = mod.desired_native(base_domain="ddvnguyen.com")
    urls = {a["name"]: a["url"] for a in apps}

    assert urls["MyApp"] == "https://myapp.ddvnguyen.com/dashboard"
    assert urls["URLSvc"] == "https://urlsvc.example.com/ui"
    assert urls["SLSvc"] == "https://slsvc.ddvnguyen.com/"


def test_path_routes_split_upstreams():
    svc = serviceslib.validate_service({
        "slug": "multica", "host": "127.0.0.1", "port": 13701,
        "path_routes": [{"paths": ["/api/*", "/ws"], "not_paths": ["/api/upload-file"],
                         "host": "10.10.10.21", "port": 8080}],
    })
    cfg = serviceslib.build_caddy_config([svc])
    for server in cfg["apps"]["http"]["servers"].values():
        route = next(r for r in server["routes"]
                     if r.get("match") == [{"host": ["multica.ddvnguyen.com"]}])
        api, web = route["handle"][-1]["routes"]
        assert api["match"] == [{"path": ["/api/*", "/ws"], "not": [{"path": ["/api/upload-file"]}]}]
        assert api["handle"][0]["upstreams"] == [{"dial": "10.10.10.21:8080"}]
        assert web["handle"][0]["upstreams"] == [{"dial": "127.0.0.1:13701"}]


@pytest.mark.parametrize("bad", [{}, [{"paths": [], "host": "a", "port": 1}],
                                 [{"paths": ["api"], "host": "a", "port": 1}],
                                 [{"paths": ["/a"], "host": "", "port": 1}]])
def test_path_routes_rejects_bad_input(bad):
    with pytest.raises(serviceslib.ServiceError):
        serviceslib.validate_service({"slug": "x", "host": "a", "port": 1, "path_routes": bad})
