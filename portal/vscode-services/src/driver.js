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
