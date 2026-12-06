"use strict";
// Bundled vscode-services (M-750 slice 1). Modules inlined below.
const __mods = {};
__mods["./driver"] = (function() {
const module = { exports: {} };
const require = (name) => {
  if (name.startsWith("./") || name.startsWith("../")) {
    const key = name.endsWith(".js") ? name.slice(0, -3) : name;
    if (__mods[key]) return __mods[key].exports;
  }
  return globalThis.__servicesRequire(name);
};
"use strict";
// CDP driver behind server-browser mode: one headless Chromium page per
// service tab, spoken to over a private pipe (--remote-debugging-pipe).
// Frames (PNG screenshots) and input travel over the editor connection.
// No vscode dependency: node --test exercises this against a fake transport.
const { spawn } = require("node:child_process");

const CHROME_ARGS = (profileDir) => [
  "--headless=new",
  "--disable-gpu",
  "--no-sandbox",
  "--hide-scrollbars",
  "--remote-debugging-pipe",
  "--user-data-dir=" + profileDir,
  "about:blank",
];

function nextId(state) {
  state.seq += 1;
  return state.seq;
}

// Minimal CDP framing over stdio: messages are JSON + NUL separator like
// Chromium's --remote-debugging-pipe (each message NUL-terminated).
function createSession(transport) {
  const state = { seq: 0, pending: new Map(), buf: "", targetId: null, sessionId: null };
  const handlers = { event: () => {} };
  transport.onData((chunk) => {
    state.buf += chunk;
    let i;
    while ((i = state.buf.indexOf("\0")) >= 0) {
      const raw = state.buf.slice(0, i);
      state.buf = state.buf.slice(i + 1);
      if (!raw.trim()) continue;
      let msg;
      try { msg = JSON.parse(raw); } catch { continue; }
      if (msg.id != null && state.pending.has(msg.id)) {
        const { resolve, reject } = state.pending.get(msg.id);
        state.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || "cdp error"));
        else resolve(msg.result || {});
      } else if (msg.method) {
        handlers.event(msg);
      }
    }
  });
  return {
    onEvent(fn) { handlers.event = fn; },
    send(method, params) {
      const id = nextId(state);
      return new Promise((resolve, reject) => {
        state.pending.set(id, { resolve, reject });
        transport.write(JSON.stringify({ id, method, params: params || {} }) + "\0");
      });
    },
    pendingCount() { return state.pending.size; },
    state,
  };
}

async function openPage(session, url) {
  const { targetId } = await session.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await session.send("Target.attachToTarget", { targetId, flatten: true });
  await session.send("Page.enable", {}, sessionId);
  await session.send("Page.navigate", { url }, sessionId);
  return { targetId, sessionId };
}

async function capturePng(session, sessionId) {
  const { data } = await session.send("Page.captureScreenshot", { format: "png" }, sessionId);
  return data;
}

async function sendInput(session, sessionId, event) {
  if (event.type === "mousemove" || event.type === "mousedown" || event.type === "mouseup") {
    await session.send("Input.dispatchMouseEvent", {
      type: event.type === "mousemove" ? "mouseMoved" : event.type === "mousedown" ? "mousePressed" : "mouseReleased",
      x: event.x | 0, y: event.y | 0, button: "left", clickCount: 1,
    }, sessionId);
  } else if (event.type === "key") {
    await session.send("Input.dispatchKeyEvent", {
      type: event.text ? "char" : "keyDown", text: event.text || undefined,
      windowsVirtualKeyCode: event.keyCode || 0,
    }, sessionId);
  } else if (event.type === "wheel") {
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseWheel", x: event.x | 0, y: event.y | 0,
      deltaX: event.deltaX || 0, deltaY: event.deltaY || 0,
    }, sessionId);
  }
}

function launchChromium(profileDir, chromePath) {
  const child = spawn(chromePath || "chromium", CHROME_ARGS(profileDir), { stdio: ["pipe", "pipe", "pipe"] });
  return {
    child,
    transport: {
      write(d) { child.stdin.write(d); },
      onData(fn) {
        child.stdout.on("data", (c) => fn(c.toString("utf8")));
        child.stderr.on("data", () => {});
      },
    },
    close() { try { child.kill(); } catch { /* already dead */ } },
  };
}

module.exports = { createSession, openPage, capturePng, sendInput, launchChromium, CHROME_ARGS };

return module;
})();
__mods["./registry"] = (function() {
const module = { exports: {} };
const require = (name) => {
  if (name.startsWith("./") || name.startsWith("../")) {
    const key = name.endsWith(".js") ? name.slice(0, -3) : name;
    if (__mods[key]) return __mods[key].exports;
  }
  return globalThis.__servicesRequire(name);
};
"use strict";
// Pure helpers for the Services extension: port parsing and the portal's
// services.tsv registry. No vscode dependency so node --test can load this.
const fs = require("node:fs");

function parsePortInput(text) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  if (!/^\d{1,5}$/.test(t)) return null;
  const n = Number(t);
  if (n < 1 || n > 65535) return null;
  return n;
}

function parseServicesTsv(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length < 2) continue;
    const port = Number((f[1] || "").trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    out.push({
      name: (f[0] || "").trim(),
      port,
      group: (f[2] || "Other").trim() || "Other",
      title: (f[3] || "").trim(),
      description: (f[4] || "").trim(),
      path: (f[5] || "/").trim() || "/",
    });
  }
  return out;
}

function loadServices(tsvPath) {
  return parseServicesTsv(fs.readFileSync(tsvPath, "utf8"));
}

function findService(services, name) {
  return services.find((s) => s.name === name) || null;
}

module.exports = { parsePortInput, parseServicesTsv, loadServices, findService };

return module;
})();
__mods["./panels"] = (function() {
const module = { exports: {} };
const require = (name) => {
  if (name.startsWith("./") || name.startsWith("../")) {
    const key = name.endsWith(".js") ? name.slice(0, -3) : name;
    if (__mods[key]) return __mods[key].exports;
  }
  return globalThis.__servicesRequire(name);
};
"use strict";
// Webview panels: one VS Code tab per service port. Two modes share one tab.
// Server-browser (default): <img> fed by PNG snapshots from headless
// Chromium; pointer/keyboard events post back to the extension host.
// Direct: an <iframe> on code-server's /proxy/<port>/<path>.
// Query changes (e.g. tabs, embeds) update the open panel in place instead
// of opening a second tab: the panel key includes the query, and a message
// with a new query re-navigates the existing panel.
const path = require("node:path");

function panelKey(port, subpath) {
  return `services:${port}:${subpath || "/"}`;
}

function proxyUrl(port, subpath) {
  const p = subpath && subpath.startsWith("/") ? subpath : "/" + (subpath || "");
  return `/proxy/${port}${p}`;
}

function targetUrl(port, subpath, host) {
  const h = host || "127.0.0.1";
  const p = subpath && subpath.startsWith("/") ? subpath : "/" + (subpath || "");
  return `http://${h}:${port}${p}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// Webview HTML for a service tab. CSP: only the webview's own cspSource plus
// data: images (snapshots). The direct iframe points at same-origin /proxy/,
// so no extra frame-src is needed.
function serviceTabHtml(opts) {
  const title = escapeHtml(opts.title || `:${opts.port}`);
  const mode = opts.mode === "direct" ? "direct" : "browser";
  const subpath = escapeHtml(opts.subpath || "/");
  const nonce = escapeHtml(opts.nonce || "NONCE");
  const csp = opts.cspSource || "CSP";
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${csp} data:; media-src ${csp} data:; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-src ${csp};">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>html,body{margin:0;height:100%;background:#1e1e1e;color:#ccc;font:13px system-ui}header{display:flex;gap:8px;align-items:center;padding:6px 10px;background:#252526}button{background:#3c3c3c;color:#ccc;border:0;padding:4px 10px;cursor:pointer}button[aria-pressed="true"]{background:#094771;color:#fff}#addr{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9a9a9a}#shot{max-width:100%;display:block;margin:0 auto;cursor:crosshair}#direct{width:100%;height:calc(100vh - 41px);border:0;display:none}#err{padding:20px;display:none}</style>
</head>
<body data-mode="${mode}" data-port="${opts.port}" data-subpath="${subpath}">
<header>
<button id="back" title="Back">←</button><button id="fwd" title="Forward">→</button>
<button id="reload" title="Reload">⟳</button>
<span id="addr">:${opts.port}${subpath}</span>
<button id="mBrowser" aria-pressed="${mode === "browser" ? "true" : "false"}" title="Server browser mode">Browser</button>
<button id="mDirect" aria-pressed="${mode === "direct" ? "true" : "false"}" title="Direct /proxy frame">Direct</button>
<button id="openExt" title="Open in browser tab (direct mode)">↗</button>
</header>
<img id="shot" alt="service snapshot" style="display:${mode === "browser" ? "block" : "none"}">
<iframe id="direct" title="service frame" style="display:${mode === "direct" ? "block" : "none"}"></iframe>
<div id="err"></div>
<script nonce="${nonce}">
"use strict";
const vscode = acquireVsCodeApi();
let state = vscode.getState() || {};
let mode = document.body.dataset.mode;
let port = Number(document.body.dataset.port);
let subpath = document.body.dataset.subpath;
const shot = document.getElementById("shot");
const frame = document.getElementById("direct");
const addr = document.getElementById("addr");
const errBox = document.getElementById("err");
function show(parts) {
  if (parts.mode) {
    mode = parts.mode;
    document.body.dataset.mode = mode;
    document.getElementById("mBrowser").setAttribute("aria-pressed", String(mode === "browser"));
    document.getElementById("mDirect").setAttribute("aria-pressed", String(mode === "direct"));
    shot.style.display = mode === "browser" ? "block" : "none";
    frame.style.display = mode === "direct" ? "block" : "none";
  }
  if (parts.subpath != null) { subpath = parts.subpath; document.body.dataset.subpath = subpath; }
  addr.textContent = ":" + port + subpath;
  if (mode === "direct") frame.src = "/proxy/" + port + subpath;
  vscode.setState(Object.assign(state, { mode, subpath }));
}
function fail(msg) { errBox.style.display = "block"; errBox.textContent = String(msg); }
// Host -> webview messages: {command:"snapshot",png:"data:.."} |
// {command:"navigate",subpath,mode} | {command:"error",message}
window.addEventListener("message", (e) => {
  const m = e.data || {};
  if (m.command === "snapshot" && m.png) shot.src = m.png;
  else if (m.command === "navigate") show(m);
  else if (m.command === "error") fail(m.message);
});
document.getElementById("mBrowser").onclick = () => { vscode.postMessage({ command: "mode", mode: "browser" }); };
document.getElementById("mDirect").onclick = () => { vscode.postMessage({ command: "mode", mode: "direct" }); };
document.getElementById("reload").onclick = () => { vscode.postMessage({ command: "reload" }); };
document.getElementById("back").onclick = () => { vscode.postMessage({ command: "back" }); };
document.getElementById("fwd").onclick = () => { vscode.postMessage({ command: "forward" }); };
document.getElementById("openExt").onclick = () => { vscode.postMessage({ command: "openExternal" }); };
function pos(ev) { const r = shot.getBoundingClientRect(); return { x: Math.round(ev.clientX - r.left), y: Math.round(ev.clientY - r.top) }; }
shot.addEventListener("mousemove", (ev) => { const p = pos(ev); vscode.postMessage(Object.assign({ command: "input", type: "mousemove" }, p)); });
shot.addEventListener("mousedown", (ev) => { const p = pos(ev); vscode.postMessage(Object.assign({ command: "input", type: "mousedown" }, p)); });
shot.addEventListener("mouseup", (ev) => { const p = pos(ev); vscode.postMessage(Object.assign({ command: "input", type: "mouseup" }, p)); });
shot.addEventListener("wheel", (ev) => { const p = pos(ev); vscode.postMessage(Object.assign({ command: "input", type: "wheel", deltaX: Math.round(ev.deltaX), deltaY: Math.round(ev.deltaY) }, p)); }, { passive: true });
window.addEventListener("keydown", (ev) => { vscode.postMessage({ command: "input", type: "key", key: ev.key, keyCode: ev.keyCode || ev.which || 0 }); });
// Query changes inside the open page (links with ?tab= etc.) come back here
// via multica:navigate so the extension can update the panel address.
window.addEventListener("multica:navigate", (ev) => {
  const to = ev && ev.detail && ev.detail.to;
  if (typeof to === "string") vscode.postMessage({ command: "navigated", to });
});
show({ mode, subpath });
vscode.postMessage({ command: "ready" });
</script>
</body>
</html>`;
}

module.exports = { panelKey, proxyUrl, targetUrl, serviceTabHtml, escapeHtml };

return module;
})();
__mods["./extension"] = (function() {
const module = { exports: {} };
const require = (name) => {
  if (name.startsWith("./") || name.startsWith("../")) {
    const key = name.endsWith(".js") ? name.slice(0, -3) : name;
    if (__mods[key]) return __mods[key].exports;
  }
  return globalThis.__servicesRequire(name);
};
"use strict";
// Extension activation: the two slice-1 commands. The vscode API is only
// required here, so pure helpers stay testable with node --test.
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

function activate(context) {
  const vscode = require("vscode");
  const registry = require("./registry");
  const panels = require("./panels");
  const { launchChromium, createSession, openPage, capturePng, sendInput } = require("./driver");

  const openPanels = new Map(); // panelKey -> { panel, session, sessionId, target, port, subpath, mode, poll }
  const tsvPath = path.join(__dirname, "..", "..", "services.tsv");
  const profileDir = () => {
    const d = path.join(os.homedir(), ".config", "services-tabs");
    fs.mkdirSync(d, { recursive: true });
    return d;
  };

  function rememberMode(port, mode) {
    try {
      const key = `services.mode.${port}`;
      context.globalState.update(key, mode);
    } catch { /* state is best-effort */ }
  }
  function lastMode(port) {
    try { return context.globalState.get(`services.mode.${port}`) === "direct" ? "direct" : "browser"; }
    catch { return "browser"; }
  }

  function showError(port, message) {
    vscode.window.showErrorMessage(`Services :${port}: ${message}`);
  }

  async function openPort(port, opts) {
    opts = opts || {};
    const subpath = typeof opts.subpath === "string" && opts.subpath.startsWith("/") ? opts.subpath : "/";
    const key = panels.panelKey(port, subpath.split("?")[0]);
    const existing = openPanels.get(key);
    // Query-only change on an open panel: re-navigate in place (M-750).
    if (existing && existing.panel) {
      existing.subpath = subpath;
      existing.panel.webview.postMessage({ command: "navigate", subpath, mode: existing.mode });
      existing.panel.reveal(vscode.ViewColumn.One);
      if (existing.mode === "browser") await refreshSnapshot(existing).catch((e) => showError(port, e.message));
      return existing;
    }
    const mode = opts.mode || lastMode(port);
    const panel = vscode.window.createWebviewPanel(
      "servicesTab", `:${port}${subpath}`, vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    const entry = { panel, port, subpath, mode, session: null, sessionId: null, target: null, poll: null };
    openPanels.set(key, entry);
    panel.webview.html = panels.serviceTabHtml({
      port, subpath, mode, title: opts.title || `:${port}`,
      nonce: String(Date.now()), cspSource: panel.webview.cspSource,
    });
    panel.webview.onDidReceiveMessage(async (msg) => {
      try { await onMessage(entry, msg || {}); }
      catch (e) { panel.webview.postMessage({ command: "error", message: e.message }); }
    });
    panel.onDidDispose(() => {
      clearInterval(entry.poll);
      if (entry.target && entry.session) {
        entry.session.send("Target.closeTarget", { targetId: entry.target.targetId }).catch(() => {});
      }
      openPanels.delete(key);
    });
    if (mode === "browser") await startBrowser(entry).catch((e) => {
      panel.webview.postMessage({ command: "error", message: e.message });
    });
    else panel.webview.postMessage({ command: "navigate", subpath, mode });
    panel.reveal(vscode.ViewColumn.One);
    return entry;
  }

  async function startBrowser(entry) {
    const { port, subpath } = entry;
    const host = "127.0.0.1";
    const url = panels.targetUrl(port, subpath, host);
    const chrome = launchChromium(profileDir(), process.env.SERVICES_CHROME_PATH);
    const session = createSession(chrome.transport);
    entry.chrome = chrome;
    entry.session = session;
    const target = await openPage(session, url);
    entry.target = target;
    entry.sessionId = target.sessionId;
    const png = await capturePng(session, target.sessionId);
    entry.panel.webview.postMessage({ command: "snapshot", png: "data:image/png;base64," + png });
    clearInterval(entry.poll);
    entry.poll = setInterval(() => {
      refreshSnapshot(entry).catch(() => {});
    }, 1000);
    if (entry.poll.unref) entry.poll.unref();
  }

  async function refreshSnapshot(entry) {
    if (!entry.session || !entry.sessionId) return;
    const png = await capturePng(entry.session, entry.sessionId);
    entry.panel.webview.postMessage({ command: "snapshot", png: "data:image/png;base64," + png });
  }

  async function onMessage(entry, msg) {
    const { port } = entry;
    if (msg.command === "ready" || msg.command === "reload") {
      if (entry.mode === "browser") {
        if (!entry.session) await startBrowser(entry);
        else {
          await entry.session.send("Page.navigate", { url: panels.targetUrl(port, entry.subpath) }, entry.sessionId);
          await refreshSnapshot(entry);
        }
      } else {
        entry.panel.webview.postMessage({ command: "navigate", subpath: entry.subpath, mode: entry.mode });
      }
    } else if (msg.command === "mode") {
      entry.mode = msg.mode === "direct" ? "direct" : "browser";
      rememberMode(port, entry.mode);
      entry.panel.webview.postMessage({ command: "navigate", subpath: entry.subpath, mode: entry.mode });
      if (entry.mode === "browser") await startBrowser(entry);
    } else if (msg.command === "input") {
      if (entry.mode === "browser" && entry.session && entry.sessionId) {
        await sendInput(entry.session, entry.sessionId, msg);
        await refreshSnapshot(entry);
      }
    } else if (msg.command === "navigated" && typeof msg.to === "string") {
      // In-page query change (multica:navigate): keep one tab per path.
      const m = msg.to.match(/^https?:\/\/[^/]+(\/[^?]*)?(\?[^#]*)?/);
      entry.subpath = (m && ((m[1] || "/") + (m[2] || ""))) || "/";
      entry.panel.title = `:${port}${entry.subpath}`;
    } else if (msg.command === "back") {
      if (entry.session) await entry.session.send("Page.navigateToHistoryEntry", {}, entry.sessionId).catch(() => {});
    } else if (msg.command === "forward") {
      if (entry.session) await entry.session.send("Page.navigateToHistoryEntry", {}, entry.sessionId).catch(() => {});
    } else if (msg.command === "openExternal") {
      vscode.env.openExternal(vscode.Uri.parse(panels.proxyUrl(port, entry.subpath)));
    }
  }

  async function pickPort() {
    const text = await vscode.window.showInputBox({
      prompt: "Port on ddv-server to open in a tab",
      placeHolder: "e.g. 4320",
      validateInput: (v) => (registry.parsePortInput(v) == null ? "Enter a port 1-65535" : null),
    });
    if (text == null) return null;
    return registry.parsePortInput(text);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("services.openPort", async () => {
      const port = await pickPort();
      if (port != null) await openPort(port);
    }),
    vscode.commands.registerCommand("services.openService", async () => {
      let services = [];
      try { services = registry.loadServices(tsvPath); } catch (e) { showError("?", `cannot read services.tsv: ${e.message}`); return; }
      const pick = await vscode.window.showQuickPick(
        services.map((s) => ({ label: `${s.name}  :${s.port}`, description: s.title, detail: s.description, service: s })),
        { placeHolder: "Open a registered service in a tab" }
      );
      if (pick) await openPort(pick.service.port, { subpath: pick.service.path || "/", title: pick.service.title || pick.service.name });
    })
  );

  return { openPort, openPanels };
}

function deactivate() {}

module.exports = { activate, deactivate };

return module;
})();
module.exports = __mods["./extension"].exports;
