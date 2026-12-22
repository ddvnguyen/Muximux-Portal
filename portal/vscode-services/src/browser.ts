// browser.ts — one pipe-transport chromium, one CDP page target per tab.
//
// No TCP port is opened: the browser speaks over --remote-debugging-pipe.
// Each tab gets its own page target with an independent session; closing
// the tab closes the target. Screenshots are JPEG frames pulled on demand.

import * as fs from 'fs';
import { ChildProcess } from 'child_process';
import {
  CdpSession,
  PipeTransport,
  attachToPageTarget,
  launchPipeBrowser,
} from './cdp';

export interface TabHandle {
  targetId: string;
  sessionId: string;
  url(port: number, urlPath: string): string;
}

export interface BrowserOptions {
  binary: string;
  profileDir: string;
  width: number;
  height: number;
}

const DEFAULT_WIDTH = 1366;
const DEFAULT_HEIGHT = 850;

function candidateBinaries(): string[] {
  const fromEnv = process.env.SERVICES_CHROMIUM?.split(':').filter(Boolean) ?? [];
  const playwrightShell =
    `${process.env.HOME ?? ''}/.cache/ms-playwright/chromium_headless_shell-1255` +
    `/chrome-headless-shell-linux64/chrome-headless-shell`;
  const playwrightFull =
    `${process.env.HOME ?? ''}/.cache/ms-playwright/chromium-1255` +
    `/chrome-linux64/chrome`;
  return [
    ...fromEnv,
    playwrightShell,
    playwrightFull,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/firefox',
  ];
}

export function resolveBinary(explicit?: string): string {
  const candidates = explicit ? [explicit] : candidateBinaries();
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // try next
    }
  }
  throw new Error(
    'No chromium binary found. Set SERVICES_CHROMIUM to a chrome/chromium path.',
  );
}

/**
 * Origins the extension may open, resolved in one place so a popup, an
 * address entry and an openPage call cannot disagree about where a tab
 * points. The server the extension runs on; add a host here only when it
 * is the same machine.
 */
export const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '10.88.0.1'] as const;

export function isLocalHostname(host: string): boolean {
  return (LOCAL_HOSTS as readonly string[]).includes(host);
}

export function isLocalUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' && isLocalHostname(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Normalize a typed address into an http URL on a local host. Accepts a
 * bare port ("4320"), a bare path ("/app/?x=1"), a bare host or a
 * full URL:
 *  - a bare host gets http:// so it does not silently try https
 *  - 127.0.0.1 is normalized to localhost: they are the same socket, and
 *    one spelling would otherwise produce a different URL/tab than the other.
 *    Other local hosts (10.88.0.1) are kept as typed: they are a different
 *    binding, not an alias for localhost.
 *  - a non-local host or non-http scheme is refused (returns null)
 *
 * `fallbackPort` binds a bare path or a host without a port to the port
 * of the tab the text came from.
 */
export function resolveLocalTarget(
  input: string,
  fallbackPort?: number,
): string | null {
  let raw = input.trim();
  if (!raw) {
    return null;
  }
  if (/^\d+$/.test(raw)) {
    raw = `http://127.0.0.1:${fallbackPort ?? raw}/`;
  } else if (/^\//.test(raw)) {
    if (fallbackPort === undefined) {
      return null;
    }
    raw = `http://127.0.0.1:${fallbackPort}${raw}`;
  } else if (!/^https?:\/\//i.test(raw)) {
    raw = `http://${raw}`;
  }
  if (/^\[[^\]]+\](:\d+)?$/.test(raw)) {
    // Bare IPv6 literal: `new URL` would need a scheme, and it cannot be
    // guessed whether a trailing port was part of the literal.
    raw = `http://${raw}/`;
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || !isLocalHostname(u.hostname)) {
    return null;
  }
  if (u.hostname === '127.0.0.1') {
    u.hostname = 'localhost';
  }
  return u.toString();
}

export class ServerBrowser {
  private child: ChildProcess | null = null;
  private transport: PipeTransport | null = null;
  private session: CdpSession | null = null;
  private starting: Promise<void> | null = null;
  // Targets the extension created itself via openPage. Target discovery
  // fires targetCreated for these too; the popup handler must ignore them
  // or every openPage opens a duplicate popup tab for its own target.
  private ownTargets = new Set<string>();

  constructor(
    private readonly opts: BrowserOptions,
    private readonly popupHandler?: (info: {
      targetId: string;
      openerId?: string;
      url: string;
    }) => Promise<string | null>,
  ) {}

  start(): Promise<void> {
    if (this.starting) {
      return this.starting;
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.starting = promise;
    launchPipeBrowser({
      binary: this.opts.binary,
      profileDir: this.opts.profileDir,
      width: this.opts.width || DEFAULT_WIDTH,
      height: this.opts.height || DEFAULT_HEIGHT,
    }).then(
      ({ child, transport }) => {
        this.child = child;
        this.transport = transport;
        this.session = new CdpSession(transport);
        child.once('exit', () => {
          this.child = null;
          this.transport = null;
          this.session = null;
          this.starting = null;
        });
        resolve();
      },
      (err: Error) => {
        this.starting = null;
        reject(err);
      },
    );
    return promise;
  }

  stop(): void {
    try {
      this.child?.kill('SIGTERM');
    } catch {
      // already gone
    }
    this.child = null;
    this.transport = null;
    this.session = null;
    this.starting = null;
  }

  private requireSession(): CdpSession {
    if (!this.session) {
      throw new Error('server browser is not running');
    }
    return this.session;
  }

  /** Subscribe to new targets (popups/window.open) before opening a page. */
  async watchPopups(): Promise<void> {
    await this.start();
    const session = this.requireSession();
    await session.send('Target.setDiscoverTargets', { discover: true }).catch(() => undefined);
    session.events.on('Target.targetCreated', (params: unknown) => {
      const info = params as {
        targetInfo?: { targetId?: unknown; openerId?: unknown; url?: unknown; type?: unknown };
      };
      const ti = info.targetInfo;
      if (!ti || ti.type !== 'page' || typeof ti.targetId !== 'string') {
        return;
      }
      // Ignore targets the extension created itself: discovery fires for
      // openPage's createTarget too, and a popup tab must come from a
      // window.open (which sets openerId), not from our own open.
      if (this.ownTargets.has(ti.targetId)) {
        this.ownTargets.delete(ti.targetId);
        return;
      }
      const openerId = typeof ti.openerId === 'string' ? ti.openerId : undefined;
      if (!openerId) {
        return;
      }
      const url = typeof ti.url === 'string' ? ti.url : '';
      void this.popupHandler?.({
        targetId: ti.targetId,
        openerId,
        url,
      });
    });
  }

  async openPage(url: string, fallbackPort?: number): Promise<TabHandle> {
    await this.start();
    const session = this.requireSession();
    if (!isLocalUrl(url)) {
      const normalized = resolveLocalTarget(url, fallbackPort);
      if (!normalized) {
        throw new Error(`not a local http origin: ${url}`);
      }
      url = normalized;
    }
    // Slice 3 popups: auto-attach window.open targets in the same browser
    // so new windows are not dropped; Page.enable per target still applies.
    await session.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => undefined);
    // Slice 3 downloads/uploads: files save to the downloads dir without
    // prompting; file choosers are answered by intercepting the dialog and
    // forwarding paths from the host UI.
    await session.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: process.env.SERVICES_DOWNLOADS_DIR,
      eventsEnabled: true,
    }).catch(() => undefined);
    const created = (await session.send('Target.createTarget', { url })) as {
      targetId?: unknown;
    };
    if (typeof created.targetId !== 'string') {
      throw new Error('createTarget returned no targetId');
    }
    const targetId = created.targetId;
    this.ownTargets.add(targetId);
    const sessionId = await attachToPageTarget(session, targetId);
    await session.send('Page.enable', {}, sessionId);
    // File chooser dialogs route to the host open dialog (see
    // Page.fileChooserOpened subscription in extension.ts).
    await session
      .send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId)
      .catch(() => undefined);
    // Wait for first load (with timeout; page may keep streaming).
    await this.waitForLoad(sessionId, 15000).catch(() => undefined);
    return {
      targetId,
      sessionId,
      url: (port: number, urlPath: string) =>
        `http://127.0.0.1:${port}${urlPath || '/'}`,
    };
  }

  /** Attach to an already-created popup target (window.open). */
  async attachPopup(
    targetId: string,
    url: string,
    fallbackPort?: number,
  ): Promise<TabHandle> {
    await this.start();
    const session = this.requireSession();
    if (!isLocalUrl(url)) {
      // Target discovery often carries an empty or not-yet-committed
      // URL (about:blank); only a committed local page becomes a tab.
      const normalized = resolveLocalTarget(url, fallbackPort);
      if (!normalized) {
        throw new Error(`popup is not a local http page: ${url || 'about:blank'}`);
      }
    }
    await session.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => undefined);
    const sessionId = await attachToPageTarget(session, targetId);
    await session.send('Page.enable', {}, sessionId);
    // File chooser dialogs route to the host open dialog (see
    // Page.fileChooserOpened subscription in extension.ts).
    await session
      .send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId)
      .catch(() => undefined);
    await this.waitForLoad(sessionId, 15000).catch(() => undefined);
    return {
      targetId,
      sessionId,
      url: (port: number, urlPath: string) =>
        `http://127.0.0.1:${port}${urlPath || '/'}`,
    };
  }

  private waitForLoad(sessionId: string, timeoutMs: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const session = this.requireSession();
    const onEvent = (params: unknown) => {
      void params;
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      session.events.off('Page.loadEventFired', onEvent);
    };
    session.events.on('Page.loadEventFired', onEvent);
    return promise;
  }

  /**
   * Navigate a page to a typed address, accepting the same forms as the
   * address bar: a bare port, a bare path or a local URL. Returns the
   * normalized URL, or null when it is not a local http target.
   */
  async navigate(
    sessionId: string,
    input: string,
    fallbackPort?: number,
  ): Promise<string | null> {
    const target = resolveLocalTarget(input, fallbackPort);
    if (!target) {
      return null;
    }
    const session = this.requireSession();
    await session.send('Page.navigate', { url: target }, sessionId);
    await this.waitForLoad(sessionId, 15000).catch(() => undefined);
    return target;
  }

  async history(sessionId: string, delta: -1 | 1): Promise<boolean> {
    const session = this.requireSession();
    const hist = (await session.send('Page.getNavigationHistory', {}, sessionId)) as {
      currentIndex?: number;
      entries?: unknown[];
    };
    const index = typeof hist.currentIndex === 'number' ? hist.currentIndex : 0;
    const entries = Array.isArray(hist.entries) ? hist.entries : [];
    const next = index + delta;
    if (next < 0 || next >= entries.length) {
      return false;
    }
    await session.send('Page.navigateToHistoryEntry', { entryId: (entries[next] as { id?: number }).id }, sessionId);
    await this.waitForLoad(sessionId, 15000).catch(() => undefined);
    return true;
  }

  async reload(sessionId: string): Promise<void> {
    const session = this.requireSession();
    await session.send('Page.reload', {}, sessionId);
    await this.waitForLoad(sessionId, 15000).catch(() => undefined);
  }

  async resize(sessionId: string, width: number, height: number): Promise<void> {
    const session = this.requireSession();
    await session.send('Page.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);
    await session.send('Emulation.setVisibleSize', { width, height }, sessionId).catch(() => undefined);
  }


  async currentUrl(sessionId: string): Promise<string> {
    const session = this.requireSession();
    const res = (await session.send('Runtime.evaluate', {
      expression: 'location.href',
      returnByValue: true,
    }, sessionId)) as { result?: { value?: unknown } };
    return typeof res.result?.value === 'string' ? res.result.value : '';
  }

  async captureJpeg(sessionId: string, quality = 60): Promise<string> {
    const session = this.requireSession();
    const res = (await session.send(
      'Page.captureScreenshot',
      { format: 'jpeg', quality },
      sessionId,
    )) as { data?: unknown };
    if (typeof res.data !== 'string' || !res.data) {
      throw new Error('captureScreenshot returned no data');
    }
    return res.data;
  }

  async mouse(
    sessionId: string,
    type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel',
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle' | 'none' = 'left',
    clickCount = 1,
    deltaY = 0,
  ): Promise<void> {
    const session = this.requireSession();
    await session.send(
      'Input.dispatchMouseEvent',
      { type, x, y, button, clickCount, ...(type === 'mouseWheel' ? { deltaY, deltaX: 0 } : {}) },
      sessionId,
    );
  }

  async key(
    sessionId: string,
    type: 'keyDown' | 'keyUp' | 'rawKeyDown' | 'char',
    key: string,
    text?: string,
    ctrl = false,
  ): Promise<void> {
    const session = this.requireSession();
    const params: Record<string, unknown> = {
      type,
      key,
      windowsVirtualKeyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : undefined,
      modifiers: ctrl ? 2 : 0,
    };
    if (text !== undefined) {
      params.text = text;
    }
    if (type === 'char' && text === undefined) {
      params.text = key;
    }
    await session.send('Input.dispatchKeyEvent', params, sessionId);
  }

  async insertText(sessionId: string, text: string): Promise<void> {
    const session = this.requireSession();
    await session.send('Input.insertText', { text }, sessionId);
  }

  async handleFileChooser(
    sessionId: string,
    files: string[],
    backendNodeId?: number,
    nodeId?: number,
  ): Promise<void> {
    const session = this.requireSession();
    const params: Record<string, unknown> = { files };
    if (typeof backendNodeId === 'number') {
      params.backendNodeId = backendNodeId;
    } else if (typeof nodeId === 'number') {
      params.nodeId = nodeId;
    }
    await session.send('DOM.setFileInputFiles', params, sessionId);
  }

  async closeTargetById(targetId: string): Promise<void> {
    if (!this.session) {
      return;
    }
    try {
      await this.session.send('Target.closeTarget', { targetId });
    } catch {
      // target already gone
    }
  }

  onBrowserEvent(
    method: string,
    listener: (params: unknown, sessionId?: string) => void,
  ): void {
    this.requireSession().events.on(method, listener);
  }

  async closePage(targetId: string, sessionId: string): Promise<void> {
    if (!this.session) {
      return;
    }
    try {
      await this.session.send('Target.closeTarget', { targetId });
    } catch {
      // target already gone
    }
    void sessionId;
  }
}
