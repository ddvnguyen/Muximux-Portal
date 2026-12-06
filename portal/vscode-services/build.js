"use strict";
// Trivial bundler: wraps each src file in its own function scope so
// top-level consts (path, fs, ...) do not collide, then exposes the
// extension entry's exports. No deps, no npm install needed.
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const out = path.join(dir, "out", "extension.js");
fs.mkdirSync(path.join(dir, "out"), { recursive: true });
const files = ["driver.js", "registry.js", "panels.js", "extension.js"];
const mods = {};
for (const f of files) {
  mods[f] = fs.readFileSync(path.join(dir, "src", f), "utf8");
}
const bundle = `"use strict";
// Bundled vscode-services (M-750 slice 1). Modules inlined below.
const __mods = {};
${files.map((f) => `__mods[${JSON.stringify("./" + f.replace(/\.js$/, ""))}] = (function() {
const module = { exports: {} };
const require = (name) => {
  if (name.startsWith("./") || name.startsWith("../")) {
    const key = name.endsWith(".js") ? name.slice(0, -3) : name;
    if (__mods[key]) return __mods[key].exports;
  }
  return globalThis.__servicesRequire(name);
};
${mods[f]}
return module;
})();`).join("\n")}
module.exports = __mods["./extension"].exports;
`;
fs.writeFileSync(out, bundle);
console.log("built", out);
