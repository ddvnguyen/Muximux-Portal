# Services (VS Code extension, M-750 slice 1)

One command opens any ddv-server port in a VS Code tab. No new subdomain,
tunnel rule, DNS record or login: `code.ddvnguyen.com` stays the only entry.

- `Services: Open Port in Tab` — any port number, registered or not.
- `Services: Open Service in Tab` — pick a named service from `services.tsv`.

Each tab has two modes (switch in the tab toolbar, remembered per port):

- **Browser (default):** a dedicated headless Chromium with a persistent
  profile (`~/.config/services-tabs`) opens `http://127.0.0.1:<port>` over a
  private pipe (`--remote-debugging-pipe`, never a TCP debug port). Snapshots
  and input travel over the editor connection. Works for every web port.
- **Direct:** an `<iframe>` on code-server's `/proxy/<port>/<path>`. Faster,
  but only for apps that tolerate a path prefix and the public Host.

Query changes re-navigate the open panel in place (one tab per path);
closing the tab closes its Chromium target. In-page query links fire the
`multica:navigate` window event, which the tab forwards to the host.

Layout: `src/` (dependency-free CommonJS: `driver.js` CDP over the pipe,
`registry.js` port/services.tsv parsing, `panels.js` webview HTML + panel
keys, `extension.js` activation), `test/` (`node --test`), `build.js`
bundles `src/` into `out/extension.js` with no npm install.
