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
