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
