# Tailnet-gain (M-1040) runbook

Goal: on a tailnet device, `https://<app>.ddvnguyen.com` loads over the
tailnet instead of Cloudflare — same URL, no per-app code. Off tailnet the
public Cloudflare path is unchanged and no badge shows. Tailscale Split DNS
for `ddvnguyen.com` (nameserver `100.108.233.103`, domain-restricted) picks
the path at resolve time; the portal Caddy `:443` server answers the
`/__tailnet-gain` check and injects `/__tailnet-gain.js` (a dot) into HTML
document responses. Only services registered in `/api/services` with
`caddy_managed=true` get routes, split-DNS entries and the badge.

## Step 1 — code + binary (safe before anything resolves to :443)

1. Deploy `portal/` to the server-01 `portal` container (diff live files
   first; never overwrite live-only changes) and install the unit templates
   in `portal/systemd/` (`portal-caddy`, `portal-services-api` read
   `.cf-dns-env`; `portal-dnsmasq` gains `--filter-AAAA --filter-rr=HTTPS`
   so Cloudflare AAAA/HTTPS answers cannot leak past split DNS).
2. Rebuild Caddy with the replace-response module and restart
   `portal-caddy`:
   `portal/scripts/build-caddy.sh /usr/local/bin/caddy` (needs Go/xcaddy;
   verify `caddy list-modules | grep replace_response`).
3. Register multica as Caddy-managed (its tunnel ingress bypasses portal
   Caddy today, upstream `https://192.168.7.99:3710`):
   `PUT /api/services/multica` with `host=192.168.7.99, port=3710,
   scheme=https, tls_insecure_skip_verify=true, caddy_managed=true`
   (keep slug/title/path/group from the existing entry). This regenerates
   `caddy.json` + `split-dns.hosts` and reloads Caddy.
4. Restart `portal-dnsmasq` (new filter flags) and `portal-services-api`.

## Step 2 — owner: Cloudflare DNS token (M-1042)

Zone-scoped `Zone → DNS → Edit` token on `ddvnguyen.com` only, written to
`/mnt/workspace/portal-config/.cf-dns-env` as `CLOUDFLARE_API_TOKEN=...`
(0600) inside the portal container, then restart `portal-services-api` and
`portal-caddy`. services-api now also recognises `.cf-dns-env`, so the next
regeneration switches the TLS policy from the internal CA to the
Cloudflare DNS issuer (`*.ddvnguyen.com`). Watch issuance in the caddy log.

## Step 3 — owner: free port 443 on server-01 (M-1042)

`tailscale serve --https=443 off`, then
`tailscale serve --bg --https=8443 http://127.0.0.1:3720`, and point
`gateway-apps.json` `tailnet_host` at
`https://cachyos-server-01.zubron-denebola.ts.net:8443` (the portal's
pgw-ping tailnet probe and X-Via host match key off this value;
`normalize_host` strips the port for Caddy matching).

## Step 4 — engineer: :443 edge + checks (before any DNS change)

```bash
incus config device add portal tailnet-https proxy \
  listen=tcp:100.108.233.103:443 connect=tcp:127.0.0.1:443
```

Then, for dsh-x, dsh-z, dsh-v and multica:
`curl --resolve <app>.ddvnguyen.com:443:100.108.233.103 https://<app>.ddvnguyen.com/__tailnet-gain`
must be 200 `ok` with a valid public certificate, the app homepage must
contain `/__tailnet-gain.js`, and login / WebSocket / streaming / a >64 KiB
upload must work (M-851). Also verify server-00 daemons/agents stay online
(only `:443` on server-01 is added; nothing existing moves).

## Step 5 — owner: enable Split DNS (last, only after step 4 passes)

Tailscale admin → DNS → custom nameserver `100.108.233.103` restricted to
`ddvnguyen.com`. Enabling earlier breaks tailnet devices (no valid cert /
nothing listening yet). Rollback: delete that nameserver entry.

## Notes / risks

- Badge is keyed on the `:443` server only. Behind the Incus proxy the
  source is 127.0.0.1, so `X-Via` remote-IP matching cannot identify the
  tailnet path — do not reuse it for the badge.
- Injection happens only on document navigations
  (`Sec-Fetch-Dest: document`) whose response is inline `text/html` (no
  `Content-Disposition`), via a `replace_response` response match;
  assets/APIs/uploads/WebSockets and all downloads (.js/HTML attachments,
  octet-stream) are never body-rewritten. Upstream
  `Accept-Encoding: identity` is forced on those document requests only,
  and `If-None-Match`/`If-Modified-Since` are deleted there so a 304 can
  never reuse a cached copy without the badge. The dot keys on the
  edge-only `X-Tailnet-Gain: 1` response header of `/__tailnet-gain`, not
  on a 200 — upstreams like freebuff/cockpit answer 200 to any path and
  would otherwise fake a dot after the tab leaves the tailnet.
- Known limit: the sole injection anchor is `</body>`. A literal
  `</body>` inside an inline script of the served HTML would be rewritten
  and break that script (reproduced in review; current app homepages each
  carry one such literal). Accepted for step 1 because the plain
  Cloudflare path is untouched, but step-4 checks must include loading
  each app homepage and confirming its inline scripts still run; if an
  app breaks, do not register it (`caddy_managed=false`) until its
  template stops emitting the literal.
- Devices with their own secure DNS (DoH/Private DNS) bypass split DNS and
  stay on Cloudflare (no dot) — correct degradation, no breakage.
- There is no automatic fallback while Tailscale is connected: if the
  server-01 edge is down, these names fail on tailnet devices until
  Tailscale is off. Accepted in the M-1040 plan.
- Services with tunnel-only routes (code, chat, gate-way, incus) stay
  public until registered in `/api/services`.
