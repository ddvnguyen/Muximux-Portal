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
