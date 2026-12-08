// extension.ts — Services extension: one command opens a port in a tab.
//
// Modes:
//   browser (default): server-side headless chromium renders the page;
//     the webview shows JPEG frames and forwards mouse/keyboard.
//   direct: an iframe on code-server's /proxy/<port>/ path (fast, but only
//     for apps that tolerate the prefix and the public Host).
//
// Query routing: the webview keeps its port in the query (?port=). The
// host listens for the multica:navigate window event (see host convention)
// and for direct messages, and re-renders an already-open tab when only
// the query changes instead of revealing a stale page.

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ServerBrowser,
  TabHandle,
  isLocalUrl,
  resolveBinary,
  resolveLocalTarget,
} from './browser';
import {
  ServiceEntry,
  SavedTab,
  downloadsDir,
  findService,
  fullPath,
  loadServices,
  portalDir,
  readSavedTabs,
  realPortalTools,
  sanitizeDownloadName,
  servicesFile,
  splitPathQuery,
  tabKey,
  validatePort,
  writeSavedTabs,
} from './services';


interface TabState {
  panel: vscode.WebviewPanel;
  port: number;
  urlPath: string;
  urlQuery: string;
  mode: 'browser' | 'direct';
  tab: TabHandle | null;
  frameTimer: NodeJS.Timeout | null;
  title: string;
}

function persistTabs(): void {
  const saved: SavedTab[] = [...tabs.values()].map((s) => ({
    port: s.port,
    urlPath: s.urlPath,
    urlQuery: s.urlQuery || undefined,
    mode: s.mode,
    title: s.title,
  }));
  try {
    writeSavedTabs(saved);
  } catch {
    // best effort: a failed restore write must not break the tab
  }
}

let browser: ServerBrowser | null = null;
const tabs = new Map<string, TabState>();
let extContext: vscode.ExtensionContext | null = null;

function browserOptions(): { binary: string; profileDir: string } {
  const home = os.homedir();
  return {
    binary: resolveBinary(),
    profileDir:
      process.env.SERVICES_PROFILE_DIR ??
      path.join(home, '.config', 'vscode-services', 'chromium-profile'),
  };
}

function getBrowser(): ServerBrowser {
  if (!browser) {
    const opts = browserOptions();
    const dir = downloadsDir();
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // best effort: Browser.setDownloadBehavior falls back silently
    }
    process.env.SERVICES_DOWNLOADS_DIR = dir;
    browser = new ServerBrowser(
      {
        binary: opts.binary,
        profileDir: opts.profileDir,
        width: 1366,
        height: 850,
      },
      async ({ targetId, url }) =>
        openPopupTab(
          targetId,
          url,
          process.env.SERVICES_DEFAULT_PORT
            ? Number(process.env.SERVICES_DEFAULT_PORT)
            : undefined,
        ),
    );
    void browser.watchPopups().catch(() => undefined);
  }
  return browser;
}

/** Open a window.open popup target as a new Services tab. Returns the CDP session id or null. */
const seenPopups = new Set<string>();
async function openPopupTab(
  targetId: string,
  discoveredUrl: string,
  fallbackPort?: number,
): Promise<string | null> {
  if (!browser || seenPopups.has(targetId)) {
    return null;
  }
  seenPopups.add(targetId);
  // Discovery usually carries an empty or not-yet-committed URL
  // (about:blank); attach first and read the committed URL from the page.
  let raw = discoveredUrl;
  if (!raw || !isLocalUrl(raw)) {
    raw = '';
  }
  let attached;
  try {
    attached = await browser.attachPopup(targetId, raw, fallbackPort);
  } catch {
    return null;
  }
  // Re-read after attach: discovery can carry a placeholder URL.
  try {
    raw = await browser.currentUrl(attached.sessionId);
  } catch {
    raw = '';
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(raw);
  } catch {
    parsed = null;
  }
  const host = parsed?.hostname ?? '';
  const isLocal =
    parsed !== null &&
    parsed.protocol !== 'about:' &&
    (host === '127.0.0.1' || host === 'localhost' || host === '10.88.0.1');
  const localPort = parsed && isLocal && /^\d+$/.test(parsed.port) ? Number(parsed.port) : 0;
  if (!isLocal || !localPort || validatePort(localPort)) {
    // Non-local or unusable popup: close the stray target so it does not
    // linger headless; the opener tab already shows its own page.
    await browser.closePage(attached.targetId, attached.sessionId).catch(() => undefined);
    return null;
  }
  const port = localPort;
  const { urlPath, urlQuery } = splitPathQuery(`${parsed?.pathname ?? '/'}${parsed?.search ?? ''}`);
  const panel = vscode.window.createWebviewPanel(
    'servicesTab',
    `:${port} popup`,
    vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true },
  );
  const nonce = Buffer.from(String(Date.now())).toString('base64');
  panel.webview.html = browserHtml(port, urlPath, nonce, panel.webview.cspSource);
  const key = `${port}${urlPath || '/'}:popup:${targetId}`;
  const state: TabState = {
    panel,
    port,
    urlPath,
    urlQuery,
    mode: 'browser',
    tab: null,
    frameTimer: null,
    title: `:${port} popup`,
  };
  tabs.set(key, state);
  const subs = extContext?.subscriptions;
  panel.webview.onDidReceiveMessage(
    (msg: unknown) => {
      if (extContext) {
        void handleWebviewMessage(state, msg, extContext);
      }
    },
    undefined,
    subs,
  );
  panel.onDidDispose(
    () => {
      if (state.frameTimer) {
        clearInterval(state.frameTimer);
      }
      const t = state.tab;
      state.tab = null;
      tabs.delete(key);
      persistTabs();
      if (t && browser) {
        void browser.closePage(t.targetId, t.sessionId);
      }
    },
    undefined,
    subs,
  );
  state.tab = attached;
  ensureWatchers();
  scheduleFrames(state);
  await pushFrame(state);
  persistTabs();
  return attached.sessionId;
}

function frameHtml(
  port: number,
  urlPath: string,
  nonce: string,
  cspSource: string,
  urlQuery = '',
): string {
  const frameSrc = `/proxy/${port}${urlPath || '/'}${urlQuery}`;
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-src ${cspSource};">
<style>html,body{margin:0;height:100%;background:#111}iframe{border:0;width:100%;height:100vh}</style>
</head><body>
<iframe src="${frameSrc.replace(/"/g, '&quot;')}"></iframe>
</body></html>`;
}

function browserHtml(
  port: number,
  urlPath: string,
  nonce: string,
  cspSource: string,
): string {
  // Nonce + acquireVsCodeApi only: no inline handlers; the script below
  // uses addEventListener and posts typed messages to the host.
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src ${cspSource};">
<style>
html,body{margin:0;height:100%;background:#111;color:#eee;font:14px system-ui;overflow:hidden}
#bar{display:flex;gap:4px;align-items:center;padding:4px 6px;background:rgba(28,28,28,.85);position:absolute;top:0;left:0;right:0;z-index:2;opacity:.35;transition:opacity .15s}
#bar:hover{opacity:1}
#bar button{background:#333;color:#eee;border:1px solid #555;border-radius:4px;padding:2px 8px;cursor:pointer;font:12px system-ui}
#bar button:hover{background:#444}
#stage{position:relative;height:100vh;display:flex;align-items:center;justify-content:center;overflow:hidden}
#shot{max-width:100%;max-height:100%;cursor:text;image-rendering:auto}
#status{position:absolute;bottom:8px;left:8px;background:rgba(0,0,0,.6);padding:2px 8px;border-radius:6px;font-size:12px}
</style>
</head><body>
<div id="bar">
<button id="back" title="Back">←</button>
<button id="fwd" title="Forward">→</button>
<button id="reload" title="Reload">⟳</button>
<button id="mode" title="Switch to direct frame">direct</button>
</div>
<div id="stage"><img id="shot" alt="page"><div id="status">connecting…</div></div>
<script nonce="${nonce}">
const vs = acquireVsCodeApi();
const shot = document.getElementById('shot');
const status = document.getElementById('status');
let scale = 1, imgW = 0, imgH = 0, lastW = 0, lastH = 0;
function viewport() { const w = Math.max(320, Math.floor(window.innerWidth)); const h = Math.max(240, Math.floor(window.innerHeight - 4)); return { w, h }; }
function noteSize(force) { const v = viewport(); if (force || v.w !== lastW || v.h !== lastH) { lastW = v.w; lastH = v.h; vs.postMessage({ type: 'viewport', width: v.w, height: v.h }); } }
window.addEventListener('resize', () => noteSize(false));
window.addEventListener('message', (ev) => {
  const m = ev.data;
  if (m && m.type === 'frame' && typeof m.png === 'string') {
    shot.src = 'data:image/jpeg;base64,' + m.png;
    if (typeof m.width === 'number' && m.width > 0) { imgW = m.width; imgH = m.height; scale = imgW / shot.clientWidth; }
    status.textContent = m.url || '';
  } else if (m && m.type === 'status') { status.textContent = String(m.text || ''); }
});
shot.addEventListener('load', () => { if (shot.naturalWidth) { scale = shot.naturalWidth / shot.clientWidth; } });
shot.addEventListener('click', (e) => { const p = toPage(e); vs.postMessage({ type: 'click', x: p.x, y: p.y }); shot.focus(); });
shot.addEventListener('mousemove', (e) => { if (e.buttons) { const p = toPage(e); vs.postMessage({ type: 'move', x: p.x, y: p.y }); } });
shot.addEventListener('wheel', (e) => { e.preventDefault(); const p = toPage(e); vs.postMessage({ type: 'wheel', x: p.x, y: p.y, deltaY: e.deltaY }); }, { passive: false });
document.addEventListener('keydown', (e) => {
  e.preventDefault();
  if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) { try { const sel = String(window.getSelection()); if (sel) { vs.postMessage({ type: 'copy', text: sel }); } } catch {} }
  vs.postMessage({ type: 'key', key: e.key, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey });
});
document.getElementById('back').addEventListener('click', () => vs.postMessage({ type: 'back' }));
document.getElementById('fwd').addEventListener('click', () => vs.postMessage({ type: 'fwd' }));
document.getElementById('reload').addEventListener('click', () => vs.postMessage({ type: 'reload' }));
document.getElementById('mode').addEventListener('click', () => vs.postMessage({ type: 'toDirect' }));
window.addEventListener('multica:navigate', (ev) => {
  const detail = ev.detail;
  let next = '';
  if (typeof detail === 'string') { next = detail; } else if (detail && typeof detail.path === 'string') { next = detail.path; }
  if (next) { vs.postMessage({ type: 'go', url: next }); }
});
noteSize(true);
vs.postMessage({ type: 'ready' });
</script>
</body></html>`;
}

async function pushFrame(state: TabState): Promise<void> {
  if (!state.tab) {
    return;
  }
  const b = getBrowser();
  try {
    const png = await b.captureJpeg(state.tab.sessionId);
    const url = await b.currentUrl(state.tab.sessionId).catch(() => '');
    state.panel.webview.postMessage({ type: 'frame', png, url });
  } catch (err) {
    state.panel.webview.postMessage({
      type: 'status',
      text: `capture failed: ${err instanceof Error ? err.message : err}`,
    });
  }
}

function scheduleFrames(state: TabState): void {
  if (state.frameTimer) { clearInterval(state.frameTimer); }
  // 2 fps live updates: cheap enough over the editor connection, live
  // enough to prove typing and page updates in slice 1.
  state.frameTimer = setInterval(() => {
    void pushFrame(state);
  }, 500);
}

async function openTab(
  context: vscode.ExtensionContext,
  port: number,
  urlPath: string,
  mode: 'browser' | 'direct',
  title: string,
  fallbackPort?: number,
): Promise<void> {
  const bad = validatePort(port);
  if (bad) {
    void vscode.window.showErrorMessage(bad);
    return;
  }
  if (!urlPath.startsWith('/')) {
    urlPath = '/' + urlPath;
  }
  const { urlPath: pathOnly, urlQuery } = splitPathQuery(urlPath);
  const key = tabKey(port, pathOnly);
  const existing = tabs.get(key);
  // Tab-per-page hosts MUST forward query changes to an already-open
  // webview (same port+path, new query or mode): re-render, don't reveal.
  if (existing) {
    let dirty = false;
    if (existing.urlQuery !== urlQuery) {
      existing.urlQuery = urlQuery;
      dirty = true;
    }
    if (existing.mode !== mode) {
      await switchMode(existing, mode, context);
    } else if (dirty) {
      if (mode === 'browser' && existing.tab) {
        await getBrowser()
          .navigate(
            existing.tab.sessionId,
            `http://127.0.0.1:${port}${fullPath(existing.urlPath, existing.urlQuery)}`,
          )
          .then(() => pushFrame(existing))
          .catch((err: Error) =>
            existing.panel.webview.postMessage({
              type: 'status',
              text: `navigate failed: ${err.message}`,
            }),
          );
      } else if (mode === 'direct') {
        const nonce = Buffer.from(String(Date.now())).toString('base64');
        existing.panel.webview.html = frameHtml(
          port,
          pathOnly,
          nonce,
          existing.panel.webview.cspSource,
          urlQuery,
        );
      }
    }
    existing.panel.reveal(vscode.ViewColumn.Active);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'servicesTab',
    title,
    vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true },
  );
  const state: TabState = {
    panel,
    port,
    urlPath: pathOnly,
    urlQuery,
    mode,
    tab: null,
    frameTimer: null,
    title,
  };
  tabs.set(key, state);

  const nonce = Buffer.from(String(Date.now())).toString('base64');
  const csp = panel.webview.cspSource;
  if (mode === 'direct') {
    panel.webview.html = frameHtml(port, pathOnly, nonce, csp, urlQuery);
  } else {
    panel.webview.html = browserHtml(port, pathOnly, nonce, csp);
    try {
      state.tab = await getBrowser().openPage(
        `http://127.0.0.1:${port}${pathOnly}${urlQuery}`,
        fallbackPort,
      );
    } catch (err) {
      panel.webview.postMessage({
        type: 'status',
        text: `browser failed: ${err instanceof Error ? err.message : err}`,
      });
    }
    if (state.tab) {
      ensureWatchers();
      scheduleFrames(state);
      await pushFrame(state);
    }
  }

  panel.webview.onDidReceiveMessage(
    (msg: unknown) => {
      void handleWebviewMessage(state, msg, context);
    },
    undefined,
    context.subscriptions,
  );
  panel.onDidDispose(
    () => {
      if (state.frameTimer) { clearInterval(state.frameTimer); }
      const t = state.tab;
      state.tab = null;
      tabs.delete(key);
      persistTabs();
      // Capture target id first: the panel/webview is disposed here and
      // reading panel.webview inside onDidDispose throws.
      if (t) {
        void getBrowser().closePage(t.targetId, t.sessionId);
      }
    },
    undefined,
    context.subscriptions,
  );
}

async function switchMode(
  state: TabState,
  mode: 'browser' | 'direct',
  _context: vscode.ExtensionContext,
): Promise<void> {
  state.mode = mode;
  const nonce = Buffer.from(String(Date.now())).toString('base64');
  const csp = state.panel.webview.cspSource;
  if (mode === 'direct') {
    if (state.frameTimer) { clearInterval(state.frameTimer); }
    state.frameTimer = null;
    const t = state.tab;
    state.tab = null;
    if (t) {
      await getBrowser().closePage(t.targetId, t.sessionId);
    }
    state.panel.webview.html = frameHtml(state.port, state.urlPath, nonce, csp, state.urlQuery);
    persistTabs();
  } else {
    state.panel.webview.html = browserHtml(
      state.port,
      state.urlPath,
      nonce,
      csp,
    );
    state.tab = await getBrowser().openPage(
      `http://127.0.0.1:${state.port}${fullPath(state.urlPath, state.urlQuery)}`,
    );
    ensureWatchers();
    scheduleFrames(state);
    await pushFrame(state);
  }
}

interface WebviewIn {
  type: string;
  x?: unknown;
  y?: unknown;
  deltaY?: unknown;
  key?: unknown;
  ctrl?: unknown;
  meta?: unknown;
  url?: unknown;
  text?: unknown;
  width?: unknown;
  height?: unknown;
}

function asWebviewMsg(msg: unknown): WebviewIn | null {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return null;
  }
  if (!('type' in msg) || typeof msg.type !== 'string') {
    return null;
  }
  return msg as WebviewIn;
}

let watchersInstalled = false;
const downloadNames = new Map<string, string>();
// Tabs that saw willBegin for each download guid; the completed event
// carries no URL, so this routes the "saved" notice to the same tabs.
const downloadOwners = new Map<string, TabState[]>();

function tabBySession(sessionId: string | undefined): TabState | undefined {
  if (!sessionId) {
    return undefined;
  }
  for (const s of tabs.values()) {
    if (s.tab?.sessionId === sessionId) {
      return s;
    }
  }
  return undefined;
}

function noteStatus(state: TabState, text: string): void {
  state.panel.webview.postMessage({ type: 'status', text });
}

/** Global CDP watchers: file-chooser dialogs (upload) and download progress. */
function ensureWatchers(): void {
  if (watchersInstalled) {
    return;
  }
  watchersInstalled = true;
  const b = getBrowser();
  // Upload: the page clicked a <input type=file>; show the host open
  // dialog and answer with the picked host paths.
  b.onBrowserEvent(
    'Page.fileChooserOpened',
    (params: unknown, sessionId?: string) => {
      const state = tabBySession(sessionId);
      if (!state?.tab) {
        return;
      }
      const tab = state.tab;
      const p = params as { backendNodeId?: unknown; mode?: unknown };
      const nodeId =
        typeof p.backendNodeId === 'number' ? p.backendNodeId : undefined;
      const many = p.mode === 'selectMultiple';
      void (async () => {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: many,
        });
        if (!picked || picked.length === 0) {
          // Dialog cancelled: tell the page so a hanging file input does
          // not leave the user guessing.
          noteStatus(state, 'upload cancelled');
          return;
        }
        await b
          .handleFileChooser(
            tab.sessionId,
            picked.map((u) => u.fsPath),
            nodeId,
          )
          .catch((err: Error) => noteStatus(state, `upload failed: ${err.message}`));
      })();
    },
  );
  // Download: begin/progress events carry no sessionId; the URL port picks
  // the owning tab, falling back to every open browser tab.
  const ownersOf = (url: string): TabState[] => {
    let port = 0;
    try {
      const u = new URL(url);
      port = /^\d+$/.test(u.port) ? Number(u.port) : 0;
    } catch {
      port = 0;
    }
    const all = [...tabs.values()].filter((s) => s.tab);
    const mine = port ? all.filter((s) => s.port === port) : [];
    return mine.length > 0 ? mine : all;
  };
  b.onBrowserEvent('Browser.downloadWillBegin', (params: unknown) => {
    const p = params as { guid?: unknown; url?: unknown; suggestedFilename?: unknown };
    const guid = typeof p.guid === 'string' ? p.guid : '';
    const raw =
      typeof p.suggestedFilename === 'string' && p.suggestedFilename
        ? p.suggestedFilename
        : 'download';
    const name = sanitizeDownloadName(raw);
    const url = typeof p.url === 'string' ? p.url : '';
    const owners = ownersOf(url);
    if (guid) {
      downloadNames.set(guid, name);
      downloadOwners.set(guid, owners);
    }
    for (const s of owners) {
      noteStatus(s, `downloading ${name}…`);
    }
  });
  b.onBrowserEvent('Browser.downloadProgress', (params: unknown) => {
    const p = params as { guid?: unknown; state?: unknown };
    if (p.state !== 'completed') {
      return;
    }
    const guid = typeof p.guid === 'string' ? p.guid : '';
    const name = (guid && downloadNames.get(guid)) || 'download';
    if (guid) {
      downloadNames.delete(guid);
    }
    const dir = downloadsDir();
    // completed carries no URL: notify the tabs recorded at willBegin for
    // this guid; unknown guids fall back to all open browser tabs.
    const owners =
      guid && downloadOwners.has(guid)
        ? (downloadOwners.get(guid) as TabState[])
        : [...tabs.values()].filter((t) => t.tab);
    if (guid) {
      downloadOwners.delete(guid);
    }
    for (const s of owners) {
      noteStatus(s, `saved ${name} to ${dir}`);
    }
  });
}

async function handleWebviewMessage(
  state: TabState,
  msg: unknown,
  context: vscode.ExtensionContext,
): Promise<void> {
  const inMsg = asWebviewMsg(msg);
  if (!inMsg) {
    return;
  }
  const kind: string = inMsg.type;
  const b = getBrowser();
  const tab = state.tab;
  switch (kind) {
    case 'ready':
      await pushFrame(state);
      break;
    case 'click':
      if (tab && typeof inMsg.x === 'number' && typeof inMsg.y === 'number') {
        await b.mouse(tab.sessionId, 'mouseMoved', inMsg.x, inMsg.y);
        await b.mouse(tab.sessionId, 'mousePressed', inMsg.x, inMsg.y);
        await b.mouse(tab.sessionId, 'mouseReleased', inMsg.x, inMsg.y);
        await pushFrame(state);
      }
      break;
    case 'move':
      if (tab && typeof inMsg.x === 'number' && typeof inMsg.y === 'number') {
        await b.mouse(tab.sessionId, 'mouseMoved', inMsg.x, inMsg.y);
      }
      break;
    case 'wheel':
      if (tab && typeof inMsg.x === 'number' && typeof inMsg.y === 'number') {
        const deltaY = typeof inMsg.deltaY === 'number' ? inMsg.deltaY : 0;
        await b.mouse(tab.sessionId, 'mouseWheel', inMsg.x, inMsg.y, 'none', 1, deltaY);
        await pushFrame(state);
      }
      break;
    case 'key':
      if (tab && typeof inMsg.key === 'string') {
        const key = inMsg.key;
        if (key.length === 1 && !inMsg.ctrl && !inMsg.meta) {
          await b.insertText(tab.sessionId, key);
        } else if (key.length === 1 && (inMsg.ctrl || inMsg.meta)) {
          // Ctrl/⌘ combos (copy/paste/cut/select-all): page handles them
          // via the key event; clipboard text itself travels as paste/copy.
          const code = key.toUpperCase();
          await b.key(tab.sessionId, 'rawKeyDown', code, undefined, true);
          await b.key(tab.sessionId, 'keyUp', code, undefined, true);
        } else if (key === 'Enter') {
          await b.key(tab.sessionId, 'rawKeyDown', 'Enter', '\r');
        } else if (key === 'Backspace') {
          await b.key(tab.sessionId, 'rawKeyDown', 'Backspace');
        } else if (key === 'Tab') {
          await b.key(tab.sessionId, 'rawKeyDown', 'Tab', '\t');
        } else if (key.startsWith('Arrow')) {
          await b.key(tab.sessionId, 'rawKeyDown', key);
        } else if (key === 'Escape') {
          await b.key(tab.sessionId, 'rawKeyDown', 'Escape');
        } else if (key === 'Delete') {
          await b.key(tab.sessionId, 'rawKeyDown', 'Delete');
        }
        await pushFrame(state);
      }
      break;
    case 'go': {
      if (typeof inMsg.url !== 'string') {
        break;
      }
      let next = inMsg.url.trim();
      if (/^\d+$/.test(next)) {
        next = `http://127.0.0.1:${next}/`;
      } else if (next.startsWith('/')) {
        next = `http://127.0.0.1:${state.port}${next}`;
      } else if (!/^https?:\/\//.test(next)) {
        next = `http://127.0.0.1:${state.port}/${next}`;
      }
      // Only localhost targets: the server browser must never be steered
      // at an arbitrary remote host.
      let parsed: URL;
      try {
        parsed = new URL(next);
      } catch {
        break;
      }
      if (!isLocalUrl(parsed.toString())) {
        state.panel.webview.postMessage({
          type: 'status',
          text: `refused non-local target ${parsed.hostname}`,
        });
        break;
      }
      if (tab) {
        const resolved = await b.navigate(tab.sessionId, next, state.port).catch(
          (err: Error) => {
            state.panel.webview.postMessage({
              type: 'status',
              text: `navigate failed: ${err.message}`,
            });
            return null;
          },
        );
        if (resolved) {
          state.urlPath = new URL(resolved).pathname || '/';
          state.urlQuery = new URL(resolved).search || '';
        }
        await pushFrame(state);
      }
      break;
    }
    case 'back':
      if (tab) {
        await b.history(tab.sessionId, -1);
        await pushFrame(state);
      }
      break;
    case 'fwd':
      if (tab) {
        await b.history(tab.sessionId, 1);
        await pushFrame(state);
      }
      break;
    case 'reload':
      if (tab) {
        await b.reload(tab.sessionId);
        await pushFrame(state);
      }
      break;
    case 'viewport':
      if (
        tab &&
        typeof inMsg.width === 'number' &&
        typeof inMsg.height === 'number'
      ) {
        const w = Math.max(320, Math.min(3840, Math.floor(inMsg.width)));
        const h = Math.max(240, Math.min(2160, Math.floor(inMsg.height)));
        await b.resize(tab.sessionId, w, h).catch((err: Error) =>
          state.panel.webview.postMessage({
            type: 'status',
            text: `resize failed: ${err.message}`,
          }),
        );
        await pushFrame(state);
      }
      break;
    case 'paste':
      if (tab && typeof inMsg.text === 'string' && inMsg.text) {
        await b.insertText(tab.sessionId, inMsg.text.slice(0, 4096));
        await pushFrame(state);
      }
      break;
    case 'copy':
      if (typeof inMsg.text === 'string' && inMsg.text) {
        await vscode.env.clipboard.writeText(inMsg.text.slice(0, 65536));
        state.panel.webview.postMessage({ type: 'status', text: 'copied' });
      }
      break;
    case 'toDirect':
      await switchMode(state, 'direct', context);
      break;
    default:
      break;
  }
}

class ServiceNode extends vscode.TreeItem {
  constructor(
    public readonly serviceName: string,
    public readonly port: number,
    public readonly mode: 'browser' | 'direct',
    public readonly urlPath: string,
    group = '',
  ) {
    super(`${serviceName}  :${port}`, vscode.TreeItemCollapsibleState.None);
    this.command = {
      command: 'services.openServiceByName',
      title: 'Open',
      arguments: [this],
    };
    // Group rides on the row instead of a group parent node: one click
    // opens a service, and the whole list stays visible at once.
    this.description = group;
    this.tooltip = `Open ${serviceName} on port ${port}${group ? ` (${group})` : ''}`;
    this.iconPath = new vscode.ThemeIcon('globe');
    this.contextValue = 'service';
  }
}

class ServicesTreeProvider implements vscode.TreeDataProvider<ServiceNode> {
  private _onDidChange = new vscode.EventEmitter<ServiceNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;
  private _message: string | undefined;

  /** Workspace folders are registry candidates, so opening the portal repo
   *  itself works even when it lives outside the conventional paths. */
  private hints(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  }

  getTreeItem(e: ServiceNode): vscode.TreeItem { return e; }

  /** Named services from the same registry the tree lists. */
  services(): ServiceEntry[] {
    const dir = portalDir(this.hints());
    return dir ? loadServices(servicesFile(dir)) : [];
  }

  getChildren(): ServiceNode[] {
    const dir = portalDir(this.hints());
    if (!dir) {
      // Say why the list is empty: a silent [] was indistinguishable from
      // "no services" and read as the view not loading.
      this._message = 'Service registry not found on this server (set SERVICES_PORTAL_DIR).';
      return [];
    }
    try {
      const services = loadServices(servicesFile(dir));
      this._message = services.length
        ? undefined
        : 'No services registered yet. Use + to add one.';
      return services.map(
        (s) =>
          new ServiceNode(s.name || `:${s.port}`, s.port, s.mode, s.servicePath, s.group),
      );
    } catch (err) {
      this._message = `Cannot read ${servicesFile(dir)}: ${
        err instanceof Error ? err.message : String(err)
      }`;
      return [];
    }
  }
  get message(): string | undefined { return this._message; }
  refresh(): void { this._onDidChange.fire(undefined); }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extContext = context;
  const treeProvider = new ServicesTreeProvider();
  const treeView = vscode.window.createTreeView('services.sidebar', {
    treeDataProvider: treeProvider,
  });
  const syncMessage = () => {
    treeView.message = treeProvider.message;
  };
  treeProvider.onDidChangeTreeData(syncMessage);
  syncMessage();
  const statusItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    90,
  );
  statusItem.name = 'Services';
  statusItem.text = '$(globe) Services';
  statusItem.tooltip = 'Services: open any localhost port in a tab. Click to choose an access address.';
  statusItem.command = 'services.openAccess';
  statusItem.show();

  context.subscriptions.push(
    treeView,
    statusItem,
    vscode.commands.registerCommand('services.openPort', async () => {
      const raw = await vscode.window.showInputBox({
        prompt: 'Port to open on ddv-server localhost (1-65535)',
        placeHolder: '4320',
        validateInput: (v: string) => {
          const n = Number(v.trim());
          const bad = validatePort(n);
          return bad ?? undefined;
        },
      });
      if (!raw) {
        return;
      }
      const port = Number(raw.trim());
      const fallbackPort = process.env.SERVICES_DEFAULT_PORT;
      const modePick = await vscode.window.showQuickPick(
        [
          { label: 'Server browser', detail: 'Works for every app', picked: true },
          { label: 'Direct frame', detail: 'Fast /proxy/<port>/ frame' },
        ],
        { placeHolder: 'Tab mode' },
      );
      if (!modePick) {
        return;
      }
      await openTab(
        context,
        port,
        '/',
        modePick.label === 'Direct frame' ? 'direct' : 'browser',
        `:${port}`,
        fallbackPort ? Number(fallbackPort) : undefined,
      );
    }),
    vscode.commands.registerCommand('services.openService', async () => {
      const services = treeProvider.services();
      if (services.length === 0) {
        void vscode.window.showWarningMessage(
          'No named services (services.tsv is empty or missing).',
        );
        return;
      }
      const pick = await vscode.window.showQuickPick(
        services.map((s: ServiceEntry) => ({
          label: `${s.name}  :${s.port}`,
          description: s.group,
          detail: s.title || s.description,
          service: s,
        })),
        { placeHolder: 'Open named service' },
      );
      if (!pick) {
        return;
      }
      const svc: ServiceEntry = (
        pick as { service: ServiceEntry }
      ).service;
      await openTab(
        context,
        svc.port,
        svc.servicePath,
        svc.mode,
        svc.title || svc.name,
      );
    }),
    vscode.commands.registerCommand('services.openServiceByName', async (node: ServiceNode) => {
      if (!node) { return; }
      await openTab(context, node.port, node.urlPath, node.mode, node.serviceName);
    }),
    vscode.commands.registerCommand('services.registerService', async () => {
      const name = await vscode.window.showInputBox({ prompt: 'Service name', ignoreFocusOut: true });
      if (!name) { return; }
      const portRaw = await vscode.window.showInputBox({ prompt: 'Port (1-65535)', ignoreFocusOut: true, validateInput: (v) => validatePort(Number(v.trim())) ?? undefined });
      if (!portRaw) { return; }
      const port = Number(portRaw.trim());
      const group = await vscode.window.showInputBox({ prompt: 'Group (optional)', ignoreFocusOut: true }) ?? '';
      const title = await vscode.window.showInputBox({ prompt: 'Title (optional)', ignoreFocusOut: true }) ?? '';
      const description = await vscode.window.showInputBox({ prompt: 'Description (optional)', ignoreFocusOut: true }) ?? '';
      const svcPath = await vscode.window.showInputBox({ prompt: 'Path (default /)', value: '/', ignoreFocusOut: true }) ?? '/';
      try {
        realPortalTools().add(name.trim(), port, { group: group.trim(), title: title.trim(), description: description.trim(), path: svcPath.trim() || '/' });
        treeProvider.refresh();
        void vscode.window.showInformationMessage(`Registered service ${name.trim()} on :${port}.`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Register failed: ${err instanceof Error ? err.message : err}`);
      }
    }),
    // Called from a row's inline trash icon (the tree item is the argument)
    // and from the palette, where it falls back to a picker.
    vscode.commands.registerCommand('services.removeService', async (arg?: unknown) => {
      let name: string | undefined;
      let port: number | undefined;
      if (arg instanceof ServiceNode) {
        name = arg.serviceName;
        port = arg.port;
      } else {
        const services = treeProvider.services();
        if (services.length === 0) { void vscode.window.showWarningMessage('No named services.'); return; }
        const pick = await vscode.window.showQuickPick(
          services.map((s) => ({ label: `${s.name}  :${s.port}`, description: s.group, service: s })),
          { placeHolder: 'Remove service' },
        );
        if (!pick) { return; }
        const svc = (pick as { service: ServiceEntry }).service;
        name = svc.name;
        port = svc.port;
      }
      const label = port === undefined ? name : `${name}  :${port}`;
      const confirm = await vscode.window.showWarningMessage(`Remove ${label}?`, { modal: true }, 'Remove');
      if (confirm !== 'Remove') { return; }
      try {
        realPortalTools().remove(name);
        treeProvider.refresh();
        void vscode.window.showInformationMessage(`Removed ${name}.`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Remove failed: ${err instanceof Error ? err.message : err}`);
      }
    }),
    vscode.commands.registerCommand('services.openAccess', async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'code.ddvnguyen.com', description: 'Cloudflare (internet)', url: 'https://code.ddvnguyen.com' },
          { label: 'tailnet address', description: 'Fast path on the tailnet', url: 'http://ddv-server:8096' },
        ],
        { placeHolder: 'Open code-server at...' },
      );
      if (!pick) { return; }
      await vscode.env.openExternal(vscode.Uri.parse(pick.url));
    }),
  );
  treeProvider.refresh();
  // Slice 3 tab restore: re-open tabs that were alive when the window
  // closed. Serial: each openTab awaits its first frame.
  for (const saved of readSavedTabs()) {
    const bad = validatePort(saved.port);
    if (bad) {
      continue;
    }
    await openTab(
      context,
      saved.port,
      fullPath(saved.urlPath, saved.urlQuery ?? ''),
      saved.mode === 'direct' ? 'direct' : 'browser',
      saved.title || `:${saved.port}`,
    ).catch(() => undefined);
  }
}

export function deactivate(): void {
  for (const [, state] of tabs) {
    if (state.frameTimer) { clearInterval(state.frameTimer); }
  }
  tabs.clear();
  browser?.stop();
  browser = null;
}

// Re-exported for tests (extension host not needed).
export { findService, loadServices, realPortalTools, validatePort };
