/* Portal palette extension (M-312, M-323 chooser). Injected into the Muximux
 * page by portal-front. Adds `port:N` / `:N` / `N` rows to the Cmd/Ctrl-K
 * palette and opens the port as a Muximux tab (lease API + hash select).
 * Denied ports show the reason inline. M-323: client-side tailnet chooser —
 * probe the tailnet gateway, rewrite /p/<n>/ iframes to it, badge tabs.
 * No Muximux code is modified. */

const PORT_RE = /^(?:port:|:)?(\d{1,5})$/i;
let registry = null;
let claimsPromise = null;

function loadClaims() {
  if (!claimsPromise) claimsPromise = loadClaimsRaw()
    .then((data) => (data && data.claims) || [])
    .catch(() => { claimsPromise = null; return []; });
  return claimsPromise;
}

function claimedUrl(text, claims) {
  try {
    const url = new URL(text.trim());
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
    const claim = claims.find((c) => Array.isArray(c.hosts) && c.hosts.includes(url.hostname) &&
      typeof c.prefix === "string" && url.pathname.startsWith(c.prefix));
    return claim ? { claim, path: url.pathname + url.search + url.hash } : null;
  } catch { return null; }
}

function openClaim(claim, path) {
  // Muximux resolves paths relative to the app's /p/<port>/ base.
  location.hash = `#${claim.app}?path=${encodeURIComponent(path.replace(/^\//, ""))}`;
}

async function restoreClaimedNavigation() {
  const params = new URLSearchParams(location.search);
  const port = Number(params.get("gateway_port"));
  const path = params.get("gateway_path");
  if (!port || !path) return;
  const claim = (await loadClaims()).find((c) => c.port === port && path.startsWith(c.prefix));
  if (!claim) return;
  const fragment = location.hash;
  history.replaceState(history.state, "", "/");
  openClaim(claim, path + fragment);
}
restoreClaimedNavigation();

function toSlug(name) {
  let t = [], n = true;
  for (let r of String(name || "")) {
    if (r >= "A" && r <= "Z") { t.push(r.toLowerCase()); n = false; }
    else if ((r >= "a" && r <= "z") || (r >= "0" && r <= "9")) { t.push(r); n = false; }
    else if (r === " " || r === "-" || r === "_") { if (!n) { t.push("-"); n = true; } }
  }
  let r = t.join("");
  return r.endsWith("-") ? r.slice(0, -1) : r;
}

function restoreInAppPath() {
  const raw = location.hash.slice(1);
  if (!raw) return;
  const slash = raw.indexOf("/");
  if (slash < 1) return;
  const slug = raw.slice(0, slash);
  const requested = raw.slice(slash + 1);
  loadClaims().then((claims) => {
    // M-502: tolerate bookmarks saved by the doubled-prefix bug (#cockpit/p/9090/podman).
    const clean = requested.replace(/^p\/\d+\//, "").replace(/^\/p\/\d+\//, "/").replace(/^\//, "");
    const claim = claims.find((item) => item.app === slug &&
      Array.isArray(item.hosts) && item.hosts.includes(location.hostname));
    const pre = claim ? (claim.prefix || "").replace(/\/$/, "") : "";
    let c = clean;
    if (claim && pre) {
      const ps = pre.replace(/^\//, "");
      if (c === ps) c = "";
      else if (ps && c.startsWith(`${ps}/`)) c = c.slice(ps.length + 1);
    }
    const path = claim ? `${pre}/${c}` : c;
    const suffix = c ? `?path=${encodeURIComponent(path.replace(/^\//, ""))}` : "";
    history.replaceState(history.state, "", `${location.pathname}${location.search}#${slug}${suffix}`);
  }).catch(() => {});
}
restoreInAppPath();

async function watchInAppPaths() {
  const claims = await loadClaims();
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.type !== "portal-gateway-path" || typeof data.path !== "string" || !data.path.startsWith("/")) return;
    const frame = [...document.querySelectorAll("iframe[src]")].find((item) => item.contentWindow === event.source);
    if (!frame) return;
    let frameUrl;
    try { frameUrl = new URL(frame.src, location.href); } catch { return; }
    const claim = claims.find((item) => item.port === data.port &&
      Array.isArray(item.hosts) && item.hosts.includes(frameUrl.hostname) &&
      item.hosts.includes(location.hostname));
    if (event.origin !== frameUrl.origin) return;

    const match = frameUrl.pathname.match(/^\/p\/(\d+)(?:\/|$)/);
    const framePort = match ? Number(match[1]) : null;
    if (framePort !== null && framePort !== data.port) return;

    // M-502: the shim posts location.pathname, which inside the gateway starts
    // with /p/<port>. Strip it (claimed apps first strip to their prefix,
    // then to the claim) so the hash never becomes #cockpit/p/9090/podman.
    const inApp = data.path.replace(new RegExp(`^/p/${data.port}(?=/|$)`), "") || "/";
    // In-app URL paths for all portal apps: apps without a claim
    // (Cockpit, Grafana, ...) track by slug.
    let slug, prefix = "";
    if (claim) {
      slug = claim.app;
      prefix = (claim.prefix || "").replace(/\/$/, "");
    } else {
      const appName = frame.getAttribute("data-app") || frame.getAttribute("title");
      slug = appName ? toSlug(appName) : null;
    }
    if (!slug) return;

    let appPath;
    if (prefix) {
      if (inApp !== prefix && !inApp.startsWith(`${prefix}/`)) return;
      appPath = inApp.slice(prefix.length) || "/";
    } else {
      appPath = inApp;
    }

    const route = appPath === "/" && !data.path.includes("?") && !data.path.includes("#")
      ? `#${slug}`
      : `#${slug}${appPath.startsWith("/") ? appPath : "/" + appPath}`;
    history.replaceState(history.state, "", `${location.pathname}${location.search}${route}`);
  });
}
watchInAppPaths();

const FAB_SIZE_KEY = "portal.fab.size";
const FAB_SCALES = { small: 0.8, medium: 1, large: 1.25 };
function applyFabSize(value) {
  const scale = FAB_SCALES[value] || FAB_SCALES.medium;
  document.documentElement.style.setProperty("--portal-fab-scale", `${scale}`);
  document.documentElement.setAttribute("data-portal-fab-size", value in FAB_SCALES ? value : "medium");
  const fab = document.querySelector('[role="navigation"].fixed.z-40');
  if (fab) {
    // Scale the FAB container around its bottom-right corner: no override
    // of Muximux's own width/height/padding, so light/dark themes keep
    // their shape and the button stays draggable.
    fab.style.transform = `scale(${scale})`;
    fab.style.transformOrigin = "bottom right";
  }
}
function syncFabSize() {
  let value = "medium";
  try { value = localStorage.getItem(FAB_SIZE_KEY) || "medium"; } catch { /* private mode */ }
  applyFabSize(value);
}
syncFabSize();
window.addEventListener("storage", (event) => { if (event.key === FAB_SIZE_KEY) syncFabSize(); });
let fabSyncScheduled = false;
new MutationObserver(() => {
  if (fabSyncScheduled) return;
  fabSyncScheduled = true;
  requestAnimationFrame(() => {
    fabSyncScheduled = false;
    syncFabSize();
  });
}).observe(document.documentElement, { childList: true, subtree: true });

let sid = null;
try { sid = sessionStorage.getItem("portal.ext.session"); } catch { sid = null; }
if (!sid) {
  try {
    sid = (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/-/g, "").slice(0, 16);
  } catch { sid = (Date.now().toString(36) + Math.random().toString(36).slice(2, 14)).slice(0, 16); }
  try { sessionStorage.setItem("portal.ext.session", sid); } catch { /* private mode */ }
}

function parsePort(text) {
  const m = PORT_RE.exec((text || "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

async function loadRegistry() {
  if (registry) return registry;
  try {
    const res = await fetch("/ports/v1/registry", { cache: "no-store" });
    if (res.ok) registry = await res.json();
  } catch { /* search still works for bare ports */ }
  return registry || { entries: [] };
}

function palette() {
  const dlg = document.querySelector('[role="dialog"]');
  if (!dlg) return null;
  const input = dlg.querySelector(".command-palette-input");
  if (!input) return null;
  const modal = dlg.querySelector(".command-palette-modal") || dlg;
  let list = modal.querySelector("ul, ol");
  return { dlg, modal, input, list };
}
/* M-714: close the palette through Muximux's own close path. Removing the
 * dialog node directly leaves App.svelte's showCommandPalette stuck true, so
 * the next Ctrl+K is a no-op until the user presses Escape, and the focus
 * trap never runs its destroy hook (background stays inert). Clicking the
 * backdrop invokes its onclose handler (showCommandPalette = false) and lets
 * Svelte unmount the dialog; Escape is the keyboard equivalent and
 * dlg.remove() only the last resort. */
function closePalette() {
  const dlg = document.querySelector('[role="dialog"]');
  if (!dlg) return;
  const backdrop = dlg.classList && dlg.classList.contains("command-palette-backdrop")
    ? dlg
    : dlg.querySelector(".command-palette-backdrop");
  if (backdrop && typeof backdrop.click === "function") {
    backdrop.click();
    return;
  }
  const input = dlg.querySelector(".command-palette-input");
  if (input && typeof KeyboardEvent !== "undefined") {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    return;
  }
  dlg.remove();
}

function resultItem(port, title, sub, denied, action) {
  const li = document.createElement("li");
  li.setAttribute("data-portal-ext", "1");
  li.style.cssText = "max-width:100%;overflow:hidden;";
  const btn = document.createElement("button");
  btn.className = "command-palette-item w-full px-4 min-h-[52px] flex items-center space-x-3 text-start py-3";
  btn.setAttribute("type", "button");
  btn.dataset.selected = "false";
  btn.onmouseenter = () => {
    palette()?.dlg.querySelectorAll(".command-palette-item").forEach((b) => { b.dataset.selected = "false"; });
    btn.dataset.selected = "true";
  };
  btn.innerHTML =
    '<div style="flex:none;width:32px;height:32px;border-radius:8px;background:#1f2937;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;">:</div>' +
    '<div style="flex:1;min-width:0;text-align:left;"><div style="font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>' +
    '<div style="font-size:13px;opacity:.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div></div>';
  btn.children[1].children[0].textContent = title;
  btn.children[1].children[1].textContent = sub;
  if (!denied) btn.addEventListener("click", action || (() => openPort(port)));
  else btn.setAttribute("aria-disabled", "true");
  li.append(btn);
  return li;
}
function clearOurs(root) {
  (root || document).querySelectorAll("[data-portal-ext]").forEach((e) => e.remove());
  // unhide the empty-state Muximux owns (we hide it while our rows show)
  (root || document).querySelectorAll("[data-portal-ext-hidden]").forEach((e) => {
    e.hidden = false;
    e.removeAttribute("data-portal-ext-hidden");
  });
}

function hideEmptyState(modal) {
  for (const d of modal.querySelectorAll("div")) {
    if ((d.textContent || "").includes("No results found") && !d.hidden) {
      d.hidden = true;
      d.setAttribute("data-portal-ext-hidden", "1");
    }
  }
}

function fabSizeRow() {
  const li = document.createElement("li");
  li.setAttribute("data-portal-ext", "1");
  li.style.cssText = "max-width:100%;overflow:hidden;";
  const btn = document.createElement("button");
  btn.className = "command-palette-item w-full px-4 min-h-[52px] flex items-center space-x-3 text-start py-3";
  btn.setAttribute("type", "button");
  btn.dataset.selected = "false";
  btn.onmouseenter = () => {
    palette()?.dlg.querySelectorAll(".command-palette-item").forEach((b) => { b.dataset.selected = "false"; });
    btn.dataset.selected = "true";
  };
  let current = "medium";
  try { current = localStorage.getItem(FAB_SIZE_KEY) || "medium"; } catch { /* private mode */ }
  const next = current === "small" ? "medium" : current === "medium" ? "large" : "small";
  btn.innerHTML =
    '<div style="flex:none;width:32px;height:32px;border-radius:8px;background:#1f2937;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;">&#9679;</div>' +
    '<div style="flex:1;min-width:0;text-align:left;"><div style="font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>' +
    '<div style="font-size:13px;opacity:.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div></div>';
  btn.children[1].children[0].textContent = `Floating button size: ${current} (switch to ${next})`;
  btn.children[1].children[1].textContent = "S / M / L, saved in this browser, applied live";
  btn.addEventListener("click", () => {
    try { localStorage.setItem(FAB_SIZE_KEY, next); } catch { /* private mode */ }
    applyFabSize(next);
    palette()?.dlg.remove();
  });
  li.append(btn);
  return li;
}

function manageRow() {
  const li = document.createElement("li");
  li.setAttribute("data-portal-ext", "1");
  const btn = document.createElement("button");
  btn.className = "command-palette-item w-full px-4 min-h-[52px] flex items-center space-x-3 text-start py-3";
  btn.setAttribute("type", "button");
  btn.dataset.selected = "false";
  btn.innerHTML =
    '<div style="flex:none;width:32px;height:32px;border-radius:8px;background:#1f2937;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;">#</div>' +
    '<div style="flex:1;min-width:0;text-align:left;"><div style="font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>' +
    '<div style="font-size:13px;opacity:.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div></div>';
  btn.children[1].children[0].textContent = "Manage local ports";
  btn.children[1].children[1].textContent = "table, live status, saved profiles";
  btn.addEventListener("click", () => {
    closePalette();
    location.hash = "#/ports";
  });
  li.append(btn);
  return li;
}

let refreshing = false;
let refreshPending = false;
let lastQuery = null;

async function refresh(force) {
  if (refreshing) { refreshPending = true; return; }
  refreshing = true;
  try {
    const p = palette();
    if (!p) return;
    const q = p.input.value;
    if (!force && q === lastQuery) return; // our own DOM edits retrigger us
    lastQuery = q;
    clearOurs(p.dlg);
    const port = parsePort(q);
    const reg = await loadRegistry();
    const deep = claimedUrl(q, await loadClaims());
    const ql = (q || "").trim().toLowerCase();
    const rows = [];
    if (deep) rows.push(resultItem(deep.claim.port, "Open Multica link", "opens this page in the portal", false, () => {
      closePalette();
      openClaim(deep.claim, deep.path);
    }));
    if (port != null) {
      let reason = null;
      try {
        const res = await fetch(`/ports/v1/resolve?port=${port}`, { cache: "no-store" });
        const body = await res.json();
        if (body.action === "refuse" || res.status === 403) reason = body.reason || "denied";
      } catch { reason = "ports service unreachable"; }
      if (reason) rows.push(resultItem(port, `Port ${port} — denied`, reason, true));
      else rows.push(resultItem(port, `Open local port ${port}`, "opens as an app in the portal", false));
    }
    if (ql && ql !== "port:" && port == null && !deep) {
      for (const e of reg.entries || []) {
        const hay = `${e.title} ${e.id} :${e.port}`.toLowerCase();
        if (hay.includes(ql) && rows.length < 6) {
          rows.push(resultItem(e.port, `Open ${e.title} :${e.port}`, "opens as an app in the portal", false));
        }
      }
    }
    const fabQ = (q || "").trim().toLowerCase();
    if (!rows.length && !fabQ.includes("float") && !fabQ.includes("button") && !fabQ.includes("fab") && !fabQ.includes("size")) return;
    hideEmptyState(p.modal);
    rows.push(fabSizeRow());
    rows.push(manageRow());
    let list = p.list;
    if (!list || !p.modal.contains(list)) {
      // empty state hidden above; own list inside the modal
      list = document.createElement("ul");
      list.className = "pb-2";
      const empty = [...p.modal.querySelectorAll("div")].find((d) =>
        (d.textContent || "").includes("No results found"));
      if (empty && empty.parentElement) empty.parentElement.insertBefore(list, empty);
      else p.modal.append(list);
    }
    for (let i = rows.length - 1; i >= 0; i--) list.prepend(rows[i]);
    // our row becomes the selection so Enter picks it
    const items = p.dlg.querySelectorAll(".command-palette-item");
    items.forEach((b) => { b.dataset.selected = "false"; });
    const first = rows[0].querySelector("button:not([aria-disabled])");
    if (first) first.dataset.selected = "true";
  } finally {
    refreshing = false;
    if (refreshPending) {
      refreshPending = false;
      queueMicrotask(() => refresh());
    }
  }
}
async function openPort(port) {
  try {
    const res = await fetch("/ports/v1/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ port, session: sid }),
    });
    const body = await res.json();
    if (body.action === "refuse" || res.status === 403) {
      alert(`Port ${port} denied: ${body.reason || "deny list"}`);
      return;
    }
    if (body.error) { alert(`Could not open :${port}: ${body.error}`); return; }
    if (body && body.lease) {
      closePalette();
      try {
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(`${proto}//${location.host}/lease/v1/ws?session=${encodeURIComponent(sid)}`);
        ws.onopen = () => ws.send(JSON.stringify({ adopt: [body.lease.id] }));
      } catch { /* lease still lives out its grace window */ }
      location.hash = `#lease-${port}`;
    }
  } catch {
    alert(`Ports service unreachable — is portal-lease running?`);
  }
}

function hookInput(input) {
  if (input.dataset.portalExtHooked) return;
  input.dataset.portalExtHooked = "1";
  input.addEventListener("input", () => { lastQuery = null; refresh(); });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      const ours = document.querySelector('[data-portal-ext] button[data-selected="true"]:not([aria-disabled])');
      if (ours) {
        ev.stopImmediatePropagation();
        ev.preventDefault();
        ours.click();
      }
    }
  }, true);
}

new MutationObserver(() => {
  const p = palette();
  if (p) {
    hookInput(p.input);
    refresh();
  }
  rewritePortIframes();
}).observe(document.documentElement, { childList: true, subtree: true });

/* -- tailnet chooser (M-323) ----------------------------------------------
 * <portal-public-host> is the only URL. When this browser can reach the
 * tailnet gateway directly, /p/<n>/ iframes are rewritten to it (faster,
 * no Cloudflare hop); otherwise they stay on the Cloudflare path.
 * Chromium's Local Network Access may show a one-time "local network
 * access" prompt for <portal-public-host>; without the grant the probe
 * fails and the portal silently stays on the Cloudflare path. */

let TAILNET_HOST = "";  // set from /portal-ext/gateway-apps.json (tailnet_host); "" disables the chooser rewrite
const PROBE_TTL_MS = 60 * 1000;
let tailnetOk = null;   // null = unknown, true/false = probed
let tailnetAt = 0;
let tailnetProbe = null;
let tailnetRttMs = null;  // probe round-trip, only meaningful when tailnetOk is true

async function loadTailnetHost() {
  if (TAILNET_HOST) return TAILNET_HOST;
  try {
    const data = await loadClaimsRaw();
    if (data && typeof data.tailnet_host === "string" && data.tailnet_host) {
      TAILNET_HOST = data.tailnet_host.replace(/\/+$/, "");
    }
  } catch { /* chooser stays disabled */ }
  return TAILNET_HOST;
}

function loadClaimsRaw() {
  return fetch("/portal-ext/gateway-apps.json", { cache: "no-store" })
    .then((r) => r.ok ? r.json() : null)
    .catch(() => null);
}

async function probeTailnet(force) {
  await loadTailnetHost();
  if (!TAILNET_HOST) return false;
  const now = Date.now();
  if (!force && tailnetOk !== null && now - tailnetAt < PROBE_TTL_MS) return tailnetOk;
  if (tailnetProbe) return tailnetProbe;
  tailnetProbe = (async () => {
    const started = performance.now();
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2000);
      let res;
      try {
        res = await fetch(`${TAILNET_HOST}/pgw-ping`, { mode: "cors", cache: "no-store", signal: ctl.signal });
      } finally { clearTimeout(t); }
      tailnetOk = res.ok;
      tailnetRttMs = tailnetOk ? Math.round(performance.now() - started) : null;
    } catch { tailnetOk = false; tailnetRttMs = null; }
    tailnetAt = Date.now();
    tailnetProbe = null;
    try { sessionStorage.setItem("portal.ext.tailnet", tailnetOk ? "1" : "0"); } catch { /* private mode */ }
    renderNetPill();
    return tailnetOk;
  })();
  return tailnetProbe;
}

/* -- path indicator (M-835) ------------------------------------------------
 * One fixed pill on the portal page saying whether this tab is served over
 * the tailnet fast path or the public Cloudflare path. The chooser above
 * already knows the answer; without a visible badge a dead tailnet vhost
 * looks identical to a working one. Click re-probes. */
function ensureNetPillStyles() {
  if (document.getElementById("portal-net-pill-style")) return;
  const style = document.createElement("style");
  style.id = "portal-net-pill-style";
  style.textContent =
    "#portal-net-pill{position:fixed;right:12px;bottom:12px;z-index:2147483000;display:inline-flex;" +
    "align-items:center;gap:6px;padding:4px 10px;border-radius:999px;cursor:pointer;" +
    "font:600 12px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;" +
    "color:#e8ecf1;background:rgba(28,32,38,.88);border:1px solid rgba(255,255,255,.14);" +
    "box-shadow:0 2px 10px rgba(0,0,0,.28);user-select:none}" +
    "#portal-net-pill .dot{width:7px;height:7px;border-radius:50%;background:#9aa4b2}" +
    "#portal-net-pill[data-via=tailnet]{border-color:rgba(74,222,128,.55)}" +
    "#portal-net-pill[data-via=tailnet] .dot{background:#4ade80}" +
    "#portal-net-pill[data-via=public]{border-color:rgba(251,191,36,.5)}" +
    "#portal-net-pill[data-via=public] .dot{background:#fbbf24}";
  document.head.appendChild(style);
}

function renderNetPill() {
  if (tailnetOk === null || !document.body) return;
  if (document.getElementById("gwbadge")) return;  // /ports page has its own badge
  ensureNetPillStyles();
  let pill = document.getElementById("portal-net-pill");
  if (!pill) {
    pill = document.createElement("div");
    pill.id = "portal-net-pill";
    pill.setAttribute("role", "status");
    pill.innerHTML = '<span class="dot"></span><span class="label"></span>';
    pill.addEventListener("click", () => probeTailnet(true).then(rewritePortIframes));
    document.body.appendChild(pill);
  }
  const via = tailnetOk ? "tailnet" : "public";
  pill.dataset.via = via;
  const rtt = tailnetOk && tailnetRttMs !== null ? ` · ${tailnetRttMs} ms` : "";
  pill.querySelector(".label").textContent = `ports: ${via}${rtt}`;
  pill.title = tailnetOk
    ? `Served over Tailscale (${TAILNET_HOST}) — port tabs bypass Cloudflare. Click to re-probe.`
    : "Served over the public Cloudflare path — the tailnet gateway probe failed. Click to re-probe.";
}

function rewritePortIframes() {
  for (const f of document.querySelectorAll("iframe[src]")) {
    const src = f.getAttribute("src");
    if (tailnetOk === true && /^\/p\/\d+(?:\/|$)/.test(src)) {
      const allow = f.getAttribute("allow") || "";
      if (!allow.split(";").some((item) => item.trim().split(/\s+/)[0] === "local-network-access")) {
        f.setAttribute("allow", `${allow}${allow ? "; " : ""}local-network-access`);
      }
      f.src = TAILNET_HOST + src;
    } else if (tailnetOk === false && src.startsWith(`${TAILNET_HOST}/p/`)) {
      f.src = src.slice(TAILNET_HOST.length);
    }
  }
}

// refresh the probe when the tab becomes visible again (laptop roams networks)
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) probeTailnet().then(rewritePortIframes);
});
// early probe so iframes created on load are rewritten on arrival
probeTailnet().then(rewritePortIframes);
