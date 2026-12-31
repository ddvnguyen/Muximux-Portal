"""Shared backend library for /api/services, Caddy JSON generation, and Split-DNS sync."""

import datetime
import json
import os
import re
import shutil
import socket
import time
import urllib.error
import urllib.request

SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
# Canonical portal-managed slugs — services that ARE registered in the portal
# and get Caddy reverse-proxy routes. These were previously in RESERVED_SLUGS
# but are now allowed as first-class portal services (M-849).
CANONICAL_SLUGS = frozenset({
    "multica",
    "opencode",
    "grafana",
    "freebuff",
    "server",
})

# Existing Cloudflare DNS / tunnel hostnames under ddvnguyen.com that must not be
# hijacked by Split-DNS or Caddy. These are truly external hostnames managed
# elsewhere (Cloudflare Tunnel, other DNS records, etc.).
RESERVED_SLUGS = frozenset({
    "portal",
    "portal2",
    "code",
    "incus",
    "oauth",
    "ssh-server",
    "gate-way",
    "chat",
    "atlas",
    "code-agents",
    "paseo",
    "paseo-app",
    "paseo-test",
    "strata",
    "billion-ctx",
    "harness",
    "coder-workspaces",
    "service",
    "storeapp01",
    "ms-sql-aks-1",
    "a-ms-sql-aks-1",
    "mysql-aks",
    "a-mysql-aks",
    "mysql-x",
    "a-mysql-x",
    "zb35688313",
    "ctc-france-dev-01",
    "dev-1",
    "dev-2",
    "dev2",
    "dev3",
    "dev4",
    "dev5",
    "druid-weu-test",
    "duc-egate-feed",
    "duc-egate-omnia",
    "duc-egate-prod-feed-backend",
    "duc-egate-test-feed-backend",
    "duc-egate-wcm",
    "duc-egate-workplace",
    "duc-expo",
    "duc-feed-backend",
    "duc-feed-backend-g2test",
    "duc-feed-backend-stage",
    "duc-feed-ext",
    "duc-feed-ext-bundle",
    "duc-feed-ext-prod",
    "duc-feed-ext-prod-elex",
    "duc-feed-ext-v6",
    "duc-feed-ext2",
    "duc-feed-legacy",
    "duc-feed-legacy-prod",
    "duc-feed-legacy2",
    "duc-feed-next",
    "duc-homedev-1",
    "duc-homedev-2",
    "duc-homedev-3",
    "duc-hub-api",
    "duc-hub-endpoint",
    "duc-omnia",
    "duc-omnia-bestpractice",
    "duc-omnia-preprod",
    "duc-omnia-search",
    "duc-omnia-serve",
    "duc-omniaqapreprod-testcloud",
    "duc-reach-local",
    "duc-test-app01",
    "duc-wcm",
    "duc-wcm-bestpractice",
    "duc-wcm-preprod2",
    "duc-wcm-server",
    "duc-workplace",
    "duc-workplace-bestpractice",
    "duc1",
    "duc2",
    "duc3",
    "feed-backend",
    "feed-backend-local",
    "feed-backend-prod-local",
    "feed-ext",
    "huy1",
    "huy2",
    "huy3",
    "huy4",
    "localdev1-duc",
    "localdev2-duc",
    "matomo-aks",
    "matomo-aks-no-pvc",
    "matomo-aks-test",
    "matomo-aks-test-1",
    "matomo-aks-test-http",
    "matomo-local",
    "matomo-local-next",
    "matomo-next",
    "matomo-proxy",
    "omnia-cloud-local",
    "omnia-local",
    "reach-dev",
    "reach-dev-api",
    "search-local",
    "superset-local",
    "test-app-local",
    "wcm-local",
    "workplace-local",
})
VALID_SCHEMES = frozenset({"http", "https"})

DEFAULT_BASE_DOMAIN = "ddvnguyen.com"
DEFAULT_TAILNET_IP = "100.108.233.103"
# CGNAT (IPv4) and the Tailscale ULA (IPv6) ranges: a client inside them
# reached Caddy over the tailnet, not through the Cloudflare tunnel.
TAILNET_RANGES = ("100.64.0.0/10", "fd7a:115c:a1e0::/48")

# M-1040 tailnet-gain: on the :443 (tailnet) server only, Caddy answers a
# no-store check endpoint and injects a tiny badge script into HTML document
# responses. The script shows a dot only when the check answers, i.e. only
# when the request really arrived over the tailnet edge. Keyed on the :443
# server, NOT on X-Via: behind the Incus proxy the source address is
# 127.0.0.1, so address/header heuristics cannot tell the paths apart.
TAILNET_GAIN_CHECK_PATH = "/__tailnet-gain"
TAILNET_GAIN_SCRIPT_PATH = "/__tailnet-gain.js"
TAILNET_GAIN_SCRIPT_TAG = '<script src="/__tailnet-gain.js" defer></script>'
TAILNET_GAIN_JS = """\
(function () {
  if (window.__tailnetGain) return;
  // M-1156: top window only — a service embedded in a DSH frame must not draw
  // its own badge; the top window shows the single green dot.
  try { if (window.top !== window) return; } catch (e) { return; }
  window.__tailnetGain = 1;
  var dot = null;
  function ensure() {
    if (dot) return dot;
    dot = document.createElement('div');
    dot.id = 'tailnet-gain-dot';
    dot.title = 'Tailnet';
    dot.setAttribute('aria-label', 'Tailnet');
    dot.style.cssText = 'position:fixed;right:10px;bottom:10px;width:10px;height:10px;border-radius:50%;background:#34c759;z-index:2147483647;box-shadow:0 0 4px rgba(0,0,0,.4);display:none';
    (document.body || document.documentElement).appendChild(dot);
    return dot;
  }
  function check() {
    fetch('/__tailnet-gain', {cache: 'no-store'}).then(function (r) {
      // Show the dot only on the edge's own marker header, never on r.ok
      // alone: some upstreams (freebuff, cockpit) answer 200 to any path,
      // so an open tab that leaves the tailnet would keep a false dot.
      ensure().style.display = r.headers.get('x-tailnet-gain') === '1' ? 'block' : 'none';
    }).catch(function () { if (dot) dot.style.display = 'none'; });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
  window.addEventListener('online', check);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', check);
  else check();
})();
"""
DEFAULT_SERVICES_API_ADDR = "127.0.0.1:3742"
DEFAULT_CADDY_ADMIN = "127.0.0.1:2019"

# M-1156 catalog metadata consumed by @ddvnguyen/dsh-services (M-1157).
VALID_LEVELS = frozenset({"panel", "tab", "window"})
VALID_KINDS = frozenset({"page", "api"})
DEFAULT_LEVEL = "tab"
DEFAULT_KIND = "page"


class ServiceError(ValueError):
    """Raised when a service payload or store operation is invalid."""


def atomic_write_text(path: str, content: str, mode: int = 0o644) -> None:
    """Write text atomically via a temp file in the same directory and os.replace."""
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    tmp = os.path.join(parent, f".{os.path.basename(path)}.tmp.{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load_services(store_path: str) -> list[dict]:
    """Load services list from services.json; returns [] if file does not exist."""
    if not os.path.exists(store_path):
        return []
    try:
        with open(store_path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as exc:
        raise ServiceError(f"failed to load {store_path}: {exc}") from exc
    if isinstance(data, dict):
        services = data.get("services", [])
    elif isinstance(data, list):
        services = data
    else:
        raise ServiceError(f"invalid store format in {store_path}")
    if not isinstance(services, list):
        raise ServiceError(f"invalid services list in {store_path}")
    return [dict(s) for s in services]


def save_services(store_path: str, services: list[dict]) -> None:
    """Backup existing services.json to .bak and atomically write the updated store."""
    if os.path.exists(store_path):
        shutil.copy2(store_path, store_path + ".bak")
    payload = json.dumps({"version": 1, "services": services}, indent=2) + "\n"
    atomic_write_text(store_path, payload, mode=0o644)


def validate_service(raw: dict, *, require_slug: bool = True, existing_slug: str | None = None) -> dict:
    """Validate and normalize a service record."""
    if not isinstance(raw, dict):
        raise ServiceError("service payload must be a JSON object")

    slug = raw.get("slug", existing_slug)
    if require_slug and (not isinstance(slug, str) or not slug.strip()):
        raise ServiceError("slug is required")
    if slug is not None:
        slug = slug.strip().lower()
        if not SLUG_RE.match(slug):
            raise ServiceError("slug must match ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
        if slug in RESERVED_SLUGS:
            raise ServiceError(f"slug '{slug}' is reserved")

    host = raw.get("host")
    if not isinstance(host, str) or not host.strip():
        raise ServiceError("host is required")
    host = host.strip()
    if any(c.isspace() for c in host):
        raise ServiceError("host must not contain whitespace")

    port = raw.get("port")
    if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
        raise ServiceError("port must be an integer in 1..65535")

    scheme = str(raw.get("scheme") or "http").strip().lower()
    if scheme not in VALID_SCHEMES:
        raise ServiceError("scheme must be 'http' or 'https'")

    path = str(raw.get("path") or "/").strip()
    if not path.startswith("/"):
        path = "/" + path

    title = str(raw.get("title") or raw.get("name") or slug or "").strip()
    name = str(raw.get("name") or title or slug or "").strip()
    description = str(raw.get("description") or "").strip()
    group = str(raw.get("group") or "Apps").strip() or "Apps"
    host_header = str(raw.get("host_header") or "").strip()
    tls_insecure = bool(raw.get("tls_insecure_skip_verify", scheme == "https"))
    enabled = bool(raw.get("enabled", True))

    # public_host: override the slug-based hostname for Caddy/Split-DNS (M-849).
    # When set, Caddy matches and Split-DNS uses this instead of {slug}.{base_domain}.
    # Useful for services whose canonical hostname differs from their slug.
    public_host = str(raw.get("public_host") or "").strip() or None

    # caddy_managed: when False, the service stays in the registry but is NOT
    # included in the Caddy reverse-proxy config or Split-DNS hosts file.
    # Use for services that have their own external ingress (e.g. Cloudflare
    # Tunnel H2 directly to the upstream). Default: True (M-849).
    caddy_managed = bool(raw.get("caddy_managed", True))

    # M-1156 catalog metadata: level (panel|tab|window), pinned (bool),
    # kind (page|api). Defaults keep old records readable.
    level = str(raw.get("level") or DEFAULT_LEVEL).strip().lower()
    if level not in VALID_LEVELS:
        raise ServiceError("level must be one of: panel, tab, window")
    pinned_raw = raw.get("pinned", False)
    if not isinstance(pinned_raw, bool):
        raise ServiceError("pinned must be a boolean")
    pinned = pinned_raw
    kind = str(raw.get("kind") or DEFAULT_KIND).strip().lower()
    if kind not in VALID_KINDS:
        raise ServiceError("kind must be one of: page, api")

    icon = raw.get("icon")
    if icon is None:
        icon = {}
    elif isinstance(icon, str):
        s = icon.strip()
        icon = {"type": "url", "url": s} if s.startswith(("http://", "https://", "/")) else ({"type": "dashboard", "name": s} if s else {})
    elif not isinstance(icon, dict):
        raise ServiceError("icon must be an object or string")

    path_routes = _validate_path_routes(raw.get("path_routes"))

    record = {
        "slug": slug,
        "name": name,
        "title": title,
        "description": description,
        "group": group,
        "host": host,
        "port": port,
        "scheme": scheme,
        "tls_insecure_skip_verify": tls_insecure,
        "host_header": host_header,
        "path": path,
        "icon": icon,
        "enabled": enabled,
        "public_host": public_host,
        "caddy_managed": caddy_managed,
        "level": level,
        "pinned": pinned,
        "kind": kind,
    }
    if path_routes:
        record["path_routes"] = path_routes
    return record


def _validate_path_routes(raw) -> list[dict]:
    """Per-path upstream overrides: [{paths, not_paths?, host, port}].

    Lets one hostname send some paths to another upstream, e.g. an API that
    must stay reachable while the web UI is down.
    """
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ServiceError("path_routes must be a list")
    routes = []
    for item in raw:
        if not isinstance(item, dict):
            raise ServiceError("path_routes entries must be objects")
        paths = item.get("paths")
        not_paths = item.get("not_paths", [])
        for value in (paths, not_paths):
            if not isinstance(value, list) or not all(isinstance(p, str) and p.startswith("/") for p in value):
                raise ServiceError("path_routes paths must be lists of strings starting with /")
        if not paths:
            raise ServiceError("path_routes paths must not be empty")
        host = item.get("host")
        if not isinstance(host, str) or not host.strip() or any(c.isspace() for c in host.strip()):
            raise ServiceError("path_routes host is required")
        port = item.get("port")
        if isinstance(port, bool) or not isinstance(port, int) or not (1 <= port <= 65535):
            raise ServiceError("path_routes port must be an integer in 1..65535")
        route = {"paths": paths, "host": host.strip(), "port": port}
        if not_paths:
            route["not_paths"] = not_paths
        routes.append(route)
    return routes


def probe_service(svc: dict, timeout: float = 2.0) -> dict:
    """Probe upstream host:port via TCP connect and return health metadata."""
    t0 = time.monotonic()
    live = False
    latency_ms = None
    try:
        with socket.create_connection((svc["host"], int(svc["port"])), timeout=timeout):
            live = True
            latency_ms = round((time.monotonic() - t0) * 1000.0, 2)
    except OSError:
        live = False
    checked_at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"live": live, "latency_ms": latency_ms, "checked_at": checked_at}


def _service_hostname(svc: dict, base_domain: str) -> str:
    """Hostname a service is matched and advertised on (M-849 public_host)."""
    # normalize_host() strips scheme/port/path so a URL value ("https://x.com")
    # never reaches Caddy match.host or split-dns.hosts as-is.
    return normalize_host(svc.get("public_host") or "") or f"{svc['slug']}.{base_domain}"


def _service_rp_handler(svc: dict, base_domain: str) -> dict:
    """Handler for a registered service, honouring its path_routes."""
    default = _upstream_rp_handler(svc, base_domain)
    if not svc.get("path_routes"):
        return default
    routes = []
    for route in svc["path_routes"]:
        match: dict = {"path": route["paths"]}
        if route.get("not_paths"):
            match["not"] = [{"path": route["not_paths"]}]
        handler = _upstream_rp_handler(svc, base_domain)
        handler["upstreams"] = [{"dial": f"{route['host']}:{route['port']}"}]
        routes.append({"match": [match], "handle": [handler], "terminal": True})
    routes.append({"handle": [default]})
    return {"handler": "subroute", "routes": routes}


def _upstream_rp_handler(svc: dict, base_domain: str) -> dict:
    """Build the reverse_proxy handler for a single registered service."""
    upstream_dial = f"{svc['host']}:{svc['port']}"
    rp_handler: dict = {
        "handler": "reverse_proxy",
        "upstreams": [{"dial": upstream_dial}],
        "flush_interval": -1,
        "headers": {
            "response": {
                "delete": ["X-Frame-Options"],
                "set": {
                    "Content-Security-Policy": [
                        f"frame-ancestors 'self' https://portal.{base_domain} https://code.{base_domain}"
                        f" https://dsh-x.{base_domain} https://dsh-z.{base_domain}"
                    ]
                },
            }
        },
    }
    if svc.get("host_header"):
        rp_handler["headers"]["request"] = {
            "set": {"Host": [svc["host_header"]]}
        }
    if svc.get("scheme") == "https":
        tls_cfg: dict = {}
        if svc.get("tls_insecure_skip_verify", True):
            tls_cfg["insecure_skip_verify"] = True
        rp_handler["transport"] = {
            "protocol": "http",
            "tls": tls_cfg,
        }
    return rp_handler


def _service_reverse_proxy_route(svc: dict, base_domain: str) -> dict:
    """Build a Caddy route object for a single registered service."""
    # Skip services that are not Caddy-managed (M-849).
    if not svc.get("caddy_managed", True):
        return {}
    return {
        "match": [{"host": [_service_hostname(svc, base_domain)]}],
        "handle": [_service_rp_handler(svc, base_domain)],
        "terminal": True,
    }


def _service_tailnet_gain_routes(svc: dict, base_domain: str) -> list[dict]:
    """M-1040: :443 service routes with badge-script injection on documents.

    Document navigations (Sec-Fetch-Dest: document) get their HTML rewritten
    by replace-response to inject /__tailnet-gain.js; every other request
    takes the plain reverse-proxy route untouched (assets, APIs, uploads,
    WebSocket upgrades are never body-rewritten). Accept-Encoding is forced
    to identity upstream on document requests only, so the replacement does
    not have to fight gzip/zstd bodies, and conditional request headers are
    deleted there so a 304 can never reuse a cached copy without the badge.

    replace-response has no request routing of its own, so the handler
    carries a response match: only inline ``text/html`` responses (no
    Content-Disposition) are rewritten. Downloads — .js/HTML attachments,
    octet-stream files — pass through byte-identical even on a document
    navigation. The sole anchor is ``</body>`` (a ``</html>`` rule would
    also rewrite a literal ``</body>`` inside an inline script and break
    it; see the known-limit note in docs/TAILNET-GAIN.md).
    """
    if not svc.get("caddy_managed", True):
        return []
    hostname = _service_hostname(svc, base_domain)
    replacements = [
        {"search": "</body>", "replace": TAILNET_GAIN_SCRIPT_TAG + "</body>"},
    ]
    return [
        {
            "match": [{"host": [hostname], "header": {"Sec-Fetch-Dest": ["document"]}}],
            "handle": [
                {
                    "handler": "headers",
                    "request": {
                        "delete": ["If-None-Match", "If-Modified-Since"],
                        "set": {"Accept-Encoding": ["identity"]},
                    },
                },
                {
                    "handler": "replace_response",
                    "replacements": replacements,
                    "match": {
                        "headers": {
                            "Content-Type": ["text/html*"],
                            "Content-Disposition": None,
                        }
                    },
                },
                _service_rp_handler(svc, base_domain),
            ],
            "terminal": True,
        },
        {
            "match": [{"host": [hostname]}],
            "handle": [_service_rp_handler(svc, base_domain)],
            "terminal": True,
        },
    ]


def _tailnet_gain_routes() -> list[dict]:
    """M-1040: check endpoint + badge script, served only on :443 (tailnet)."""
    return [
        {
            "match": [{"path": [TAILNET_GAIN_CHECK_PATH]}],
            "handle": [
                {
                    "handler": "headers",
                    "response": {
                        "set": {
                            "Cache-Control": ["no-store"],
                            # Edge-only marker: the badge script keys on this
                            # header, not on a 200, so upstreams that answer
                            # 200 to any path cannot fake a tailnet dot.
                            "X-Tailnet-Gain": ["1"],
                        }
                    },
                },
                {"handler": "static_response", "status_code": 200, "body": "ok\n"},
            ],
            "terminal": True,
        },
        {
            "match": [{"path": [TAILNET_GAIN_SCRIPT_PATH]}],
            "handle": [
                {
                    "handler": "headers",
                    "response": {
                        "set": {
                            "Content-Type": ["application/javascript; charset=utf-8"],
                            "Cache-Control": ["no-store"],
                        }
                    },
                },
                {"handler": "static_response", "status_code": 200, "body": TAILNET_GAIN_JS},
            ],
            "terminal": True,
        },
    ]


def _via_header_routes(
    *, tailnet_hosts: tuple[str, ...] | list[str] = ()
) -> list[dict]:
    """M-835: label the path every response was served over.

    ``X-Via: tailnet`` when the request came in on the tailnet hostname or from
    a tailnet address, ``cloudflare`` when the tunnel stamped Cf-Ray, and
    ``direct`` otherwise (LAN). The tailnet-hostname match is the one that
    fires in practice: ``tailscale serve`` terminates TLS on :443 and proxies
    to Caddy over loopback, so the remote address is 127.0.0.1 by the time the
    request arrives. All handlers are non-terminal middleware, so evaluation
    continues into the vhost route below them.
    """

    def stamp(value: str) -> dict:
        return {
            "handle": [{"handler": "headers", "response": {"set": {"X-Via": [value]}}}],
            "terminal": False,
        }

    routes: list[dict] = []
    hosts = [normalize_host(host) for host in tailnet_hosts]
    hosts = [host for host in hosts if host]
    if hosts:
        by_host = stamp("tailnet")
        by_host["match"] = [{"host": hosts}]
        routes.append(by_host)
    by_ip = stamp("tailnet")
    by_ip["match"] = [{"remote_ip": {"ranges": list(TAILNET_RANGES)}}]
    routes.append(by_ip)
    cloudflare = stamp("cloudflare")
    cloudflare["match"] = [{"header": {"Cf-Ray": ["*"]}}]
    routes.append(cloudflare)
    routes.append(stamp("direct"))
    return routes


def normalize_host(value: str) -> str:
    """Reduce a URL or host string to a bare lowercase hostname (no scheme, port or path)."""
    host = (value or "").strip()
    if not host:
        return ""
    if "://" in host:
        host = host.split("://", 1)[1]
    host = host.split("/", 1)[0]
    if host.startswith("["):  # bracketed IPv6, keep the brackets off
        host = host.strip("[]")
    elif host.count(":") == 1:
        host = host.split(":", 1)[0]
    return host.strip().lower()


def _portal_host_routes(
    base_domain: str,
    *,
    tailnet_hosts: tuple[str, ...] | list[str] = (),
    services_api_addr: str = DEFAULT_SERVICES_API_ADDR,
    front_addr: str = "127.0.0.1:3736",
    gw_addr: str = "127.0.0.1:3738",
    lease_addr: str = "127.0.0.1:3726",
) -> list[dict]:
    """Build Caddy routes for portal.<domain>, portal2.<domain> and the tailnet host.

    The tailnet host matters for the M-323 fast path: the browser probes
    ``https://<tailnet_host>/pgw-ping`` from the public portal page. Without a
    vhost here Caddy answers 404 "not registered", the probe fails, and every
    browser silently stays on the Cloudflare path.
    """
    portal_hosts = [f"portal.{base_domain}", f"portal2.{base_domain}"]
    for host in tailnet_hosts:
        bare = normalize_host(host)
        if bare and bare not in portal_hosts:
            portal_hosts.append(bare)
    subroutes = [
        {
            "match": [{"path": ["/api/services", "/api/services/*"]}],
            "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": services_api_addr}]}],
            "terminal": True,
        },
        {
            "match": [{"path": ["/lease", "/lease/*", "/ports", "/ports/*"]}],
            "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": lease_addr}]}],
            "terminal": True,
        },
        {
            "match": [{"path": ["/pgw-sw.js", "/sw.js", "/pgw-ping"]}],
            "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": gw_addr}]}],
            "terminal": True,
        },
        {
            "match": [{"path": ["/p/*"]}],
            "handle": [
                {
                    "handler": "subroute",
                    "routes": [
                        {
                            "match": [{"method": ["GET"], "header": {"Sec-Fetch-Dest": ["document"]}}],
                            "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": front_addr}]}],
                            "terminal": True,
                        },
                        {
                            "handle": [
                                {
                                    "handler": "reverse_proxy",
                                    "upstreams": [{"dial": gw_addr}],
                                    "flush_interval": -1,
                                }
                            ],
                            "terminal": True,
                        },
                    ],
                }
            ],
            "terminal": True,
        },
        {
            "handle": [
                {
                    "handler": "encode",
                    "encodings": {"zstd": {}, "gzip": {}},
                    "prefer": ["zstd", "gzip"],
                    "match": {
                        "headers": {
                            "Content-Type": [
                                "text/html*",
                                "text/css*",
                                "text/javascript*",
                                "application/javascript*",
                                "application/json*",
                                "text/plain*",
                                "image/svg+xml*",
                            ]
                        }
                    },
                },
                {
                    "handler": "reverse_proxy",
                    "upstreams": [{"dial": front_addr}],
                    "flush_interval": -1,
                },
            ],
            "terminal": True,
        },
    ]
    return [
        {
            "match": [{"host": portal_hosts}],
            "handle": [{"handler": "subroute", "routes": subroutes}],
            "terminal": True,
        }
    ]


def build_caddy_config(
    services: list[dict],
    *,
    base_domain: str = DEFAULT_BASE_DOMAIN,
    admin_listen: str = DEFAULT_CADDY_ADMIN,
    services_api_addr: str = DEFAULT_SERVICES_API_ADDR,
    cloudflare_dns_token_present: bool = False,
    tailnet_hosts: tuple[str, ...] | list[str] = (),
) -> dict:
    """Build complete Caddy v2 JSON config for allowlist-only wildcard + portal hosts.

    The :80/:3720 server and the :443 server share the portal and service
    routes, except M-1040 tailnet-gain: the check endpoint, badge script and
    HTML injection exist only on :443, which is reachable only over the
    tailnet edge (Incus proxy 100.108.233.103:443). The public Cloudflare
    path terminates at the tunnel and never reaches :443, so no dot can
    appear there.
    """

    def _catch_all() -> dict:
        # Default catch-all returns 404 (allowlist-only)
        return {
            "handle": [
                {
                    "handler": "static_response",
                    "status_code": 404,
                    "body": "not registered\n",
                }
            ],
            "terminal": True,
        }

    http_routes: list[dict] = []
    http_routes.extend(_via_header_routes(tailnet_hosts=tailnet_hosts))
    http_routes.extend(
        _portal_host_routes(
            base_domain,
            tailnet_hosts=tailnet_hosts,
            services_api_addr=services_api_addr,
        )
    )
    for svc in services:
        if svc.get("enabled", True) and svc.get("caddy_managed", True):
            http_routes.append(_service_reverse_proxy_route(svc, base_domain))
    http_routes.append(_catch_all())

    https_routes: list[dict] = []
    https_routes.extend(_via_header_routes(tailnet_hosts=tailnet_hosts))
    https_routes.extend(_tailnet_gain_routes())
    https_routes.extend(
        _portal_host_routes(
            base_domain,
            tailnet_hosts=tailnet_hosts,
            services_api_addr=services_api_addr,
        )
    )
    for svc in services:
        if svc.get("enabled", True) and svc.get("caddy_managed", True):
            https_routes.extend(_service_tailnet_gain_routes(svc, base_domain))
    https_routes.append(_catch_all())

    if cloudflare_dns_token_present:
        issuers = [
            {
                "module": "acme",
                "challenges": {
                    "dns": {
                        "provider": {
                            "name": "cloudflare",
                            "api_token": "{env.CLOUDFLARE_API_TOKEN}",
                        }
                    }
                },
            }
        ]
    else:
        issuers = [{"module": "internal"}]

    return {
        "admin": {"listen": admin_listen},
        "apps": {
            "http": {
                "servers": {
                    "portal_http": {
                        "listen": [":80", ":3720"],
                        "automatic_https": {"disable": True},
                        "routes": http_routes,
                    },
                    "portal_https": {
                        "listen": [":443"],
                        "tls_connection_policies": [{}],
                        "routes": https_routes,
                    },
                }
            },
            "tls": {
                "automation": {
                    "policies": [
                        {
                            "subjects": [f"*.{base_domain}"],
                            "issuers": issuers,
                        }
                    ]
                }
            },
        },
    }


def reload_caddy(config: dict, admin_url: str = f"http://{DEFAULT_CADDY_ADMIN}") -> None:
    """Atomically load Caddy JSON config via Caddy's admin API /load endpoint."""
    data = json.dumps(config).encode("utf-8")
    req = urllib.request.Request(
        admin_url.rstrip("/") + "/load",
        data=data,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            resp.read()
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:300]
        raise ServiceError(f"caddy /load failed ({exc.code}): {body}") from exc
    except urllib.error.URLError as exc:
        raise ServiceError(f"caddy admin unreachable: {exc.reason}") from exc


def build_split_dns_hosts(
    services: list[dict],
    *,
    base_domain: str = DEFAULT_BASE_DOMAIN,
    tailnet_ip: str = DEFAULT_TAILNET_IP,
) -> str:
    """Generate dnsmasq addn-hosts content for all enabled services + portal."""
    lines = [
        "# Auto-generated by portal/bin/services-api. Do not edit by hand.",
        f"{tailnet_ip} portal.{base_domain}",
        f"{tailnet_ip} portal2.{base_domain}",
    ]
    for svc in services:
        if svc.get("enabled", True) and svc.get("caddy_managed", True):
            # Use public_host if set, otherwise slug-based hostname (M-849).
            # normalize_host() strips scheme/port/path from URL values.
            hostname = normalize_host(svc.get("public_host") or "") or f"{svc['slug']}.{base_domain}"
            lines.append(f"{tailnet_ip} {hostname}")
    return "\n".join(lines) + "\n"


def sync_split_dns_hosts(
    hosts_path: str,
    services: list[dict],
    *,
    base_domain: str = DEFAULT_BASE_DOMAIN,
    tailnet_ip: str = DEFAULT_TAILNET_IP,
) -> None:
    """Atomically write the Split-DNS hosts file."""
    content = build_split_dns_hosts(services, base_domain=base_domain, tailnet_ip=tailnet_ip)
    atomic_write_text(hosts_path, content, mode=0o644)
