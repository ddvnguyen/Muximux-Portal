# Services — VS Code extension for M-750 (slice 1)

Open any localhost port on ddv-server in a VS Code tab. No new ports,
no Cloudflare changes.

## Commands

- `Services: Open Port in Tab...` — port number, then mode:
  - **Server browser** (default): headless chromium on ddv-server renders
    `http://127.0.0.1:<port>`; the tab shows JPEG frames and forwards
    mouse/keyboard over the editor connection. Works for every app;
    slower than native.
  - **Direct frame**: iframe on code-server's `/proxy/<port>/`. Fast;
    only for apps that tolerate the prefix and the public Host.
- `Services: Open Named Service...` — pick from `portal/services.tsv`.

## How it works

- Chromium speaks `--remote-debugging-pipe` (fds 3/4, NUL-delimited CDP).
  No TCP debug port is opened. See `src/cdp.ts`; pipe direction is
  load-bearing: we write commands to fd 3, read responses on fd 4.
- One CDP page target per tab; closing the tab closes the target.
- Frames are `Page.captureScreenshot` JPEGs at 2 fps.
- Named services come from `portal/services.tsv` (portal-add / portal-rm
  stay the source of truth); per-service mode/path overrides live in
  `~/.config/vscode-services/services.json`.
- The address bar only navigates to 127.0.0.1/localhost/10.88.0.1.

## Build / test

```sh
cd portal/vscode-services
npm install
npm run compile
npm test            # node --test on out/test/*.test.js
npx @vscode/vsce package   # .vsix for code-server --install-extension
```

## Slice-1 evidence

- `proof-freebuff.jpg` / `proof-dshx.jpg`: server-browser screenshots.
- `e2e-tab.png`: `:4320` tab inside code-server (Freebuff live UI).
- `e2e-direct.png`: direct `/proxy/8899/` iframe tab.
- Unit tests: services registry parse/validate (9 tests).
