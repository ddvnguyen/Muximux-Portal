"use strict";
// Slice-1 contract tests: registry parsing, panel key/query behavior, CDP
// session framing, tab HTML. No browser, no network, no vscode API.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const registry = require("../src/registry");
const panels = require("../src/panels");
const driver = require("../src/driver");

test("parsePortInput accepts plain ports only", () => {
  assert.equal(registry.parsePortInput("4320"), 4320);
  assert.equal(registry.parsePortInput("  3181 "), 3181);
  for (const bad of ["", "abc", "port:1", ":4320", "1.5", "-1", "0", "65536", "3 2", null, undefined]) {
    assert.equal(registry.parsePortInput(bad), null, JSON.stringify(bad));
  }
});

test("parseServicesTsv skips comments and bad rows", () => {
  const rows = registry.parseServicesTsv(
    "# name\tport\tgroup\ttitle\tdescription\tpath\thost\trewrite\n" +
    "dsh-x\t3181\tDSH\tDSH-X\tfleet x\t/\ty\t\n" +
    "bad\tnope\tDSH\tBad\tbad\t/\tn\tn\n" +
    "freebuff\t4320\tAgents\tFreebuff\tUI\t/\tn\tn\n"
  );
  assert.deepEqual(rows.map((r) => r.name), ["dsh-x", "freebuff"]);
  assert.equal(rows[0].port, 3181);
  assert.equal(rows[1].path, "/");
});

test("panelKey is stable per path root, query navigates in place", () => {
  assert.equal(panels.panelKey(4320, "/"), panels.panelKey(4320, "/"));
  assert.notEqual(panels.panelKey(4320, "/"), panels.panelKey(4320, "/other"));
  // Same path root with different query shares the key: one tab per path.
  assert.equal(panels.panelKey(4320, "/a"), "services:4320:/a");
});

test("proxyUrl and targetUrl join paths", () => {
  assert.equal(panels.proxyUrl(4320, "/"), "/proxy/4320/");
  assert.equal(panels.proxyUrl(4320, "/x?tab=1"), "/proxy/4320/x?tab=1");
  assert.equal(panels.targetUrl(4320, "/x", "127.0.0.1"), "http://127.0.0.1:4320/x");
});

test("serviceTabHtml escapes title and carries mode", () => {
  const html = panels.serviceTabHtml({ port: 4320, subpath: "/", mode: "browser", title: '<img src=x>', nonce: "n", cspSource: "csp" });
  assert.ok(!html.includes("<img src=x>"), "title must be escaped");
  assert.ok(html.includes('data-mode="browser"'), "mode carried");
  assert.ok(html.includes("multica:navigate"), "navigate listener present");
  assert.ok(html.includes("img-src csp data:"), "CSP allows snapshot data URIs");
});

test("CDP session routes replies and emits events", async () => {
  let write = "";
  const listeners = [];
  const transport = { write(d) { write += d; }, onData(fn) { listeners.push(fn); } };
  const session = driver.createSession(transport);
  const events = [];
  session.onEvent((m) => events.push(m));
  const p = session.send("Target.createTarget", { url: "about:blank" });
  assert.equal(session.pendingCount(), 1);
  assert.ok(write.includes("Target.createTarget"));
  const id = JSON.parse(write.slice(0, write.indexOf("\0"))).id;
  listeners.forEach((fn) => fn(`{"id":${id},"result":{"targetId":"t1"}}\0`));
  assert.deepEqual(await p, { targetId: "t1" });
  listeners.forEach((fn) => fn('{"method":"Page.loadEventFired","params":{}}\0'));
  assert.equal(events.length, 1);
});

test("CDP session rejects error replies", async () => {
  const listeners = [];
  const transport = { write() {}, onData(fn) { listeners.push(fn); } };
  const session = driver.createSession(transport);
  const p = session.send("Page.enable", {});
  const id = session.state.seq;
  listeners.forEach((fn) => fn(`{"id":${id},"error":{"message":"nope"}}\0`));
  await assert.rejects(p, /nope/);
});
