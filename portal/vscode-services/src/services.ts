// services.ts — named-service registry over the portal's existing store.
//
// Slice 1: read services.tsv (written by bin/portal-add / portal-rm) plus a
// per-user override file for mode/path choices. Writes go through
// bin/portal-add / bin/portal-rm so portal and extension stay consistent.

import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ServiceEntry {
  name: string;
  port: number;
  group: string;
  title: string;
  description: string;
  servicePath: string;
  mode: 'browser' | 'direct';
}

/** Workspace-local registry root: <repo>/portal, resolved from this file. */
export function portalDir(): string {
  // out/services.js -> ../../  == vscode-services/.. == portal/
  return path.resolve(__dirname, '..', '..');
}

export function servicesFile(dir?: string): string {
  return path.join(dir ?? portalDir(), 'services.tsv');
}

function tabStateFile(): string {
  const base =
    process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return path.join(base, 'vscode-services', 'tabs.json');
}
function userStateFile(): string {
  const base =
    process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return path.join(base, 'vscode-services', 'services.json');
}

export interface SavedTab {
  port: number;
  urlPath: string;
  urlQuery?: string;
  mode: 'browser' | 'direct';
  title: string;
}

export function readSavedTabs(file?: string): SavedTab[] {
  try {
    const raw = fs.readFileSync(file ?? tabStateFile(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return (parsed as SavedTab[]).filter(
      (t) =>
        t &&
        typeof t === 'object' &&
        Number.isInteger((t as SavedTab).port) &&
        typeof (t as SavedTab).urlPath === 'string',
    );
  } catch {
    return [];
  }
}

export function writeSavedTabs(tabs: SavedTab[], file?: string): void {
  const target = file ?? tabStateFile();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(tabs, null, 2) + '\n', { mode: 0o600 });
}

export interface UserState {
  [name: string]: { mode?: 'browser' | 'direct'; servicePath?: string };
}

export function readUserState(file?: string): UserState {
  try {
    const raw = fs.readFileSync(file ?? userStateFile(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as UserState;
    }
    return {};
  } catch {
    return {};
  }
}

export function writeUserState(state: UserState, file?: string): void {
  const target = file ?? userStateFile();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(state, null, 2) + '\n', {
    mode: 0o600,
  });
}

/** Parse one services.tsv row. Returns null for comments/blank/bad rows. */
export function parseRow(line: string): Omit<
  ServiceEntry,
  'mode'
> | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return null;
  }
  const cols = trimmed.split('\t');
  if (cols.length < 2) {
    return null;
  }
  const port = Number(cols[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return {
    name: cols[0].trim(),
    port,
    group: (cols[2] ?? '').trim(),
    title: (cols[3] ?? '').trim(),
    description: (cols[4] ?? '').trim(),
    servicePath: (cols[5] ?? '').trim() || '/',
  };
}

/** Load named services, overlaying user mode/path choices. */
export function loadServices(
  file?: string,
  state?: UserState,
): ServiceEntry[] {
  const target = file ?? servicesFile();
  let raw: string;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch {
    return [];
  }
  const overlay = state ?? readUserState();
  const out: ServiceEntry[] = [];
  for (const line of raw.split('\n')) {
    const row = parseRow(line);
    if (!row || !row.name) {
      continue;
    }
    const user = overlay[row.name] ?? {};
    out.push({
      ...row,
      mode: user.mode === 'direct' ? 'direct' : 'browser',
      servicePath:
        typeof user.servicePath === 'string' && user.servicePath
          ? user.servicePath
          : row.servicePath,
    });
  }
  return out;
}

export function findService(
  name: string,
  services: ServiceEntry[],
): ServiceEntry | undefined {
  return services.find((s) => s.name === name);
}

/** Split '/path?query' into path and query (query keeps the leading '?'). */
export function splitPathQuery(raw: string): { urlPath: string; urlQuery: string } {
  const q = raw.indexOf('?');
  if (q < 0) {
    return { urlPath: raw || '/', urlQuery: '' };
  }
  return { urlPath: raw.slice(0, q) || '/', urlQuery: raw.slice(q) };
}

/** Rejoin path + query. */
export function fullPath(urlPath: string, urlQuery = ''): string {
  return `${urlPath || '/'}${urlQuery}`;
}

/** Tab identity: port + path. Query changes re-render the same tab. */
export function tabKey(port: number, urlPath: string, urlQuery = ''): string {
  return `${port}${urlPath || '/'}${urlQuery}`;
}

/** Port allowlist for "open by number": 1-65535 with no deny list.
 *  Per plan v4 Q3 the Owner chose "any port means any port"; the portal's
 *  deny list is intentionally NOT applied. */
const DENY = new Set<number>([]);

export function validatePort(port: number): string | null {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return `Port must be an integer 1-65535, got ${port}.`;
  }
  if (DENY.has(port)) {
    return `Port ${port} is reserved (infrastructure) and cannot be opened.`;
  }
  return null;
}

export interface PortalTools {
  add(
    name: string,
    port: number,
    opts?: { group?: string; title?: string; description?: string; path?: string },
  ): void;
  remove(name: string): void;
}

/** Shell out to the portal's own tools so both UIs share one store. */
export function realPortalTools(dir?: string): PortalTools {
  const root = dir ?? portalDir();
  const run = (script: string, args: string[]) => {
    const res = cp.spawnSync(script, args, {
      cwd: path.join(root, 'bin'),
      encoding: 'utf8',
      timeout: 15000,
    });
    if (res.error) {
      throw res.error;
    }
    if (res.status !== 0) {
      throw new Error(
        `${path.basename(script)} failed: ${(res.stderr || '').trim()}`,
      );
    }
  };
  return {
    add: (name, port, opts = {}) =>
      run('./portal-add', [
        name,
        String(port),
        opts.group ?? '',
        opts.title ?? '',
        opts.description ?? '',
        opts.path ?? '/',
      ]),
    remove: (name: string) => run('./portal-rm', [name]),
  };
}

/** Directory where page downloads land (set as the browser download path). */
export function downloadsDir(configBase?: string): string {
  const base =
    configBase ?? process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return path.join(base, 'vscode-services', 'downloads');
}

/** Strip directories and unsafe characters from a download file name. */
export function sanitizeDownloadName(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const clean = base
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 128);
  return clean || 'download';
}
