"""M-1040 tailnet-gain: :443-only check/badge routes and CF token detection."""

import importlib.machinery
import importlib.util
import os
import sys

import pytest

PORTAL_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(PORTAL_DIR, "lib"))
import serviceslib  # noqa: E402


def _servers(cfg):
    return cfg["apps"]["http"]["servers"]


def _paths(routes):
    out = []
    for r in routes:
        for m in r.get("match", []):
            out.extend(m.get("path", []))
    return out


def _make_service(**over):
    raw = {"slug": "dsh-z", "host": "192.168.7.99", "port": 3180}
    raw.update(over)
    return serviceslib.validate_service(raw)


def test_tailnet_gain_only_on_https_server():
    cfg = serviceslib.build_caddy_config([_make_service()])
    servers = _servers(cfg)
    https_paths = _paths(servers["portal_https"]["routes"])
    http_paths = _paths(servers["portal_http"]["routes"])
    assert "/__tailnet-gain" in https_paths
    assert "/__tailnet-gain.js" in https_paths
    assert "/__tailnet-gain" not in http_paths
    assert "/__tailnet-gain.js" not in http_paths


def test_check_and_script_routes_are_no_store():
    cfg = serviceslib.build_caddy_config([])
    routes = _servers(cfg)["portal_https"]["routes"]
    by_path = {}
    for r in routes:
        for m in r.get("match", []):
            for p in m.get("path", []):
                by_path[p] = r
    check = by_path["/__tailnet-gain"]
    assert check["handle"][0]["response"]["set"]["Cache-Control"] == ["no-store"]
    # Edge-only marker the badge keys on (not a bare 200).
    assert check["handle"][0]["response"]["set"]["X-Tailnet-Gain"] == ["1"]
    assert check["handle"][1]["handler"] == "static_response"
    assert check["handle"][1]["status_code"] == 200
    script = by_path["/__tailnet-gain.js"]
    resp_headers = script["handle"][0]["response"]["set"]
    assert "application/javascript" in resp_headers["Content-Type"][0]
    assert resp_headers["Cache-Control"] == ["no-store"]
    assert "/__tailnet-gain" in script["handle"][1]["body"]


def test_document_route_injects_badge_before_proxy():
    cfg = serviceslib.build_caddy_config([_make_service()])
    routes = _servers(cfg)["portal_https"]["routes"]
    doc_route = next(
        r for r in routes
        if r.get("match", [{}])[0].get("header", {}).get("Sec-Fetch-Dest") == ["document"]
    )
    assert doc_route["match"][0]["host"] == ["dsh-z.ddvnguyen.com"]
    handlers = [h["handler"] for h in doc_route["handle"]]
    assert handlers == ["headers", "replace_response", "reverse_proxy"]
    # Identity encoding on the document request only, so replace-response
    # never has to rewrite a gzip/zstd body; conditional headers deleted so
    # a 304 cannot reuse a cached copy without the badge.
    assert doc_route["handle"][0]["request"]["set"]["Accept-Encoding"] == ["identity"]
    assert doc_route["handle"][0]["request"]["delete"] == ["If-None-Match", "If-Modified-Since"]
    # Response match: inline text/html only — downloads (attachments,
    # octet-stream, .js) must pass through byte-identical.
    assert doc_route["handle"][1]["match"] == {
        "headers": {"Content-Type": ["text/html*"], "Content-Disposition": None}
    }
    replacements = {r["search"]: r["replace"] for r in doc_route["handle"][1]["replacements"]}
    assert replacements["</body>"].endswith("</body>")
    assert "/__tailnet-gain.js" in replacements["</body>"]
    # Sole anchor: no </html> rule (would rewrite </body> literals inside
    # inline scripts and break them).
    assert set(replacements) == {"</body>"}


def test_plain_route_follows_document_route_unrewritten():
    cfg = serviceslib.build_caddy_config([_make_service()])
    routes = _servers(cfg)["portal_https"]["routes"]
    plain = [
        r for r in routes
        if r.get("match", [{}])[0].get("host") == ["dsh-z.ddvnguyen.com"]
        and "header" not in r["match"][0]
    ]
    assert len(plain) == 1
    assert [h["handler"] for h in plain[0]["handle"]] == ["reverse_proxy"]
    # Document route must come first or document navigations would take the
    # plain route and never show the badge.
    idx_doc = next(i for i, r in enumerate(routes) if r is plain[0]) - 1
    assert routes[idx_doc]["match"][0].get("header") == {"Sec-Fetch-Dest": ["document"]}


def test_http_server_service_route_unrewritten():
    cfg = serviceslib.build_caddy_config([_make_service()])
    routes = _servers(cfg)["portal_http"]["routes"]
    svc = next(r for r in routes if r.get("match", [{}])[0].get("host") == ["dsh-z.ddvnguyen.com"])
    assert [h["handler"] for h in svc["handle"]] == ["reverse_proxy"]


def test_badge_script_keys_on_marker_header_not_status():
    # Upstreams that answer 200 to any path (freebuff, cockpit) must not be
    # able to fake a dot once the tab leaves the tailnet.
    assert "x-tailnet-gain" in serviceslib.TAILNET_GAIN_JS
    assert "r.ok ?" not in serviceslib.TAILNET_GAIN_JS


def test_badge_script_only_draws_in_top_window():
    # M-1156: services embedded in a DSH frame must not each draw a dot; the
    # top-level DSH window owns the single tailnet-gain indicator.
    assert "window.top !== window" in serviceslib.TAILNET_GAIN_JS


def test_caddy_managed_false_has_no_tailnet_gain_routes():
    cfg = serviceslib.build_caddy_config([_make_service(slug="multica", caddy_managed=False)])
    https_routes = _servers(cfg)["portal_https"]["routes"]
    assert not any(
        "multica.ddvnguyen.com" in (r.get("match", [{}])[0].get("host") or [])
        for r in https_routes
    )


def _load_services_api(tmp_dir):
    os.environ["PORTAL_CONFIG_DIR"] = tmp_dir
    os.environ["SERVICES_STORE_PATH"] = os.path.join(tmp_dir, "services.json")
    os.environ["SERVICES_TOKEN_FILE"] = os.path.join(tmp_dir, ".services.token")
    os.environ["SERVICES_CADDY_JSON"] = os.path.join(tmp_dir, "caddy.json")
    os.environ["SERVICES_SPLIT_DNS_PATH"] = os.path.join(tmp_dir, "split-dns.hosts")
    os.environ["GATEWAY_APPS_PATH"] = os.path.join(tmp_dir, "gateway-apps.json")
    os.environ["CF_DNS_TOKEN_FILE"] = os.path.join(tmp_dir, ".cf-dns-token")
    os.environ["CF_DNS_ENV_FILE"] = os.path.join(tmp_dir, ".cf-dns-env")
    os.environ["CADDY_ADMIN_URL"] = "http://127.0.0.1:2019"
    os.environ.pop("CLOUDFLARE_API_TOKEN", None)
    path = os.path.join(PORTAL_DIR, "bin", "services-api")
    loader = importlib.machinery.SourceFileLoader("services_api_tg_mod", path)
    spec = importlib.util.spec_from_loader("services_api_tg_mod", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def test_cf_token_present_from_cf_dns_env_file(tmp_path):
    mod = _load_services_api(str(tmp_path))
    assert mod._cf_token_present() is False
    env_file = tmp_path / ".cf-dns-env"
    env_file.write_text("CLOUDFLARE_API_TOKEN=\n", encoding="utf-8")
    assert mod._cf_token_present() is False
    env_file.write_text("CLOUDFLARE_API_TOKEN=cf-token-123\n", encoding="utf-8")
    assert mod._cf_token_present() is True


def test_cf_token_env_var_wins(tmp_path, monkeypatch):
    mod = _load_services_api(str(tmp_path))
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "cf-token-456")
    assert mod._cf_token_present() is True
