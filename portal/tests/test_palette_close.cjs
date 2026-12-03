// M-714: opening a port from the portal palette must close the palette through
// Muximux's own close path. Removing the dialog node directly leaves
// App.svelte's showCommandPalette stuck true, so the next Ctrl+K is a no-op
// until the user presses Escape. This harness models the Svelte state
// (showCommandPalette + mounted) the way App.svelte/CommandPalette.svelte do:
// onclose flips the flag and unmounts, while ext.js's dlg.remove() only takes
// the node away and leaves the flag true.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../ui/ports/ext.js'), 'utf8');

// Node has no KeyboardEvent global; the vm context only needs the shape
// ext.js reads (key/bubbles/cancelable).
class FakeKeyboardEvent {
  constructor(type, init = {}) { this.type = type; this.key = init.key; this.bubbles = !!init.bubbles; this.cancelable = !!init.cancelable; }
}

function makePalette(ui, { backdrop = true, input = true } = {}) {
  const dlg = {
    removedByExt: false,
    classList: { contains: (name) => backdrop && name === 'command-palette-backdrop' },
    click() {
      // CommandPalette.svelte: onclick on the backdrop -> onclose()
      ui.showCommandPalette = false;
      ui.mounted = false;
    },
    remove() {
      // The buggy path: DOM node gone, Svelte state untouched.
      this.removedByExt = true;
      ui.mounted = false;
    },
    querySelector(selector) {
      if (selector === '.command-palette-backdrop') return backdrop ? this : null;
      if (selector === '.command-palette-input') return input ? this.input : null;
      if (selector === '.command-palette-modal') return null;
      if (selector === 'ul, ol') return null;
      return null;
    },
    querySelectorAll() { return []; },
  };
  dlg.input = {
    dataset: {},
    value: '3000',
    addEventListener() {},
    dispatchEvent(event) {
      // App.svelte/CommandPalette.svelte window keydown: Escape -> onclose()
      if (event.key === 'Escape') {
        ui.showCommandPalette = false;
        ui.mounted = false;
      }
    },
  };
  return dlg;
}

function boot(options) {
  const ui = { showCommandPalette: true, mounted: true };
  const palette = makePalette(ui, options);
  const handlers = {};
  const storage = new Map();
  const location = { protocol: 'https:', host: 'portal.example', hostname: 'portal.example', pathname: '/', search: '', hash: '' };
  const context = vm.createContext({
    AbortController, URL, URLSearchParams, Date, Math, setTimeout, clearTimeout, queueMicrotask, KeyboardEvent: FakeKeyboardEvent,
    location,
    history: { state: null, replaceState() {}, pushState() {} },
    window: { addEventListener(name, callback) { handlers[name] = callback; } },
    document: {
      documentElement: { style: { setProperty() {} }, setAttribute() {} },
      hidden: false,
      addEventListener() {},
      querySelector(selector) {
        if (selector === '[role="dialog"]') return ui.mounted ? palette : null;
        return null;
      },
      querySelectorAll() { return []; },
      createElement() { return { style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, append() {}, children: [] }; },
    },
    requestAnimationFrame(callback) { callback(); },
    MutationObserver: class { observe() {} },
    sessionStorage: { getItem() { return null; }, setItem() {} },
    localStorage: { getItem(key) { return storage.get(key) ?? null; }, setItem(key, value) { storage.set(key, value); } },
    WebSocket: class { constructor() {} send() {} },
    alert(message) { throw new Error(`unexpected alert: ${message}`); },
    fetch: async (url) => String(url).includes('/ports/v1/open')
      ? { ok: true, status: 200, json: async () => ({ lease: { id: 'lease-1' } }) }
      : String(url).includes('gateway-apps.json')
        ? { ok: true, json: async () => ({ claims: [] }) }
        : { ok: false, status: 404, json: async () => ({}) },
    crypto: { randomUUID: () => 'test-session' },
  });
  vm.runInContext(source, context);
  return {
    ui, palette, handlers,
    run(expression) { return vm.runInContext(expression, context); },
    // App.svelte executeAction('search'): only opens when the flag is false
    pressCtrlK() { if (!ui.showCommandPalette) { ui.showCommandPalette = true; ui.mounted = true; } },
    paletteVisible() { return ui.showCommandPalette && ui.mounted; },
  };
}

const wait = () => new Promise((resolve) => setTimeout(resolve, 0));

(async () => {
  // Regression: open a port, then immediately Ctrl+K without pressing Escape.
  const app = boot();
  await wait();
  assert.equal(app.paletteVisible(), true, 'palette starts open');
  await app.run('openPort(3000)');
  await wait();
  assert.equal(app.ui.showCommandPalette, false, 'openPort closes via Muximux onclose, not by removing the node');
  assert.equal(app.palette.removedByExt, false, 'ext.js must not remove the palette node itself');
  app.pressCtrlK();
  assert.equal(app.paletteVisible(), true, 'Ctrl+K reopens the palette right after opening a port');

  // Escape fallback when the backdrop is not identifiable (older markup).
  const esc = boot({ backdrop: false });
  await wait();
  await esc.run('openPort(3000)');
  await wait();
  assert.equal(esc.ui.showCommandPalette, false, 'Escape fallback also runs onclose');

  // Last resort: no backdrop and no input -> remove the node.
  const bare = boot({ backdrop: false, input: false });
  await wait();
  await bare.run('openPort(3000)');
  await wait();
  assert.equal(bare.palette.removedByExt, true, 'dlg.remove() remains the last resort');

  // Source guard: every palette row action goes through closePalette().
  const direct = source.match(/\[role="dialog"\]'\)\?\.remove\(\)|p\.dlg\.remove\(\)|if \(dlg\) dlg\.remove\(\)|palette\(\)\?\.dlg\.remove\(\)/g);
  assert.equal(direct, null, 'no call site may remove the palette dialog directly');

  console.log('palette closes through onclose and reopens with Ctrl+K after openPort');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
