// services.test.ts — unit tests for registry parsing and port validation.
// Run: npm test (node --test on compiled output).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  isLocalHostname,
  isLocalUrl,
  resolveLocalTarget,
} from '../browser.js';
import {
  downloadsDir,
  fullPath,
  loadServices,
  parseRow,
  portalDir,
  portalDirCandidates,
  servicesFile,
  readSavedTabs,
  readUserState,
  sanitizeDownloadName,
  splitPathQuery,
  tabKey,
  validatePort,
  writeSavedTabs,
  writeUserState,
} from '../services.js';

describe('parseRow', () => {
  it('parses a full row', () => {
    const row = parseRow('freebuff\t4320\tAgents\tFreebuff Desktop\tcontrol UI\t/\t');
    assert.ok(row);
    assert.equal(row.name, 'freebuff');
    assert.equal(row.port, 4320);
    assert.equal(row.group, 'Agents');
    assert.equal(row.servicePath, '/');
  });

  it('defaults empty path to /', () => {
    const row = parseRow('x\t1234\tG\tT\tD\t');
    assert.ok(row);
    assert.equal(row.servicePath, '/');
  });

  it('rejects comments, blanks, bad ports', () => {
    assert.equal(parseRow('# c\t1'), null);
    assert.equal(parseRow(''), null);
    assert.equal(parseRow('   '), null);
    assert.equal(parseRow('x\tnotaport'), null);
    assert.equal(parseRow('x\t99999'), null);
    assert.equal(parseRow('x'), null);
  });
});

describe('loadServices', () => {
  it('loads tsv and overlays user mode', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-'));
    const tsv = path.join(dir, 'services.tsv');
    fs.writeFileSync(
      tsv,
      '# name\tport\ngrafana\t3000\tHydra\tGrafana\tdash\t/\n# comment\n\nfreebuff\t4320\tAgents\tFB\tui\t/fb\n',
    );
    const got = loadServices(tsv, { grafana: { mode: 'direct' } });
    assert.equal(got.length, 2);
    assert.equal(got[0].name, 'grafana');
    assert.equal(got[0].mode, 'direct');
    assert.equal(got[1].name, 'freebuff');
    assert.equal(got[1].mode, 'browser');
    assert.equal(got[1].servicePath, '/fb');
  });

  it('returns [] when the file is missing', () => {
    assert.deepEqual(loadServices('/nonexistent/services.tsv', {}), []);
  });
});

describe('user state round-trip', () => {
  it('writes and reads back', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-'));
    const file = path.join(dir, 'services.json');
    writeUserState({ dsh: { mode: 'direct', servicePath: '/x' } }, file);
    assert.deepEqual(readUserState(file), {
      dsh: { mode: 'direct', servicePath: '/x' },
    });
  });

  it('returns {} on corrupt json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-'));
    const file = path.join(dir, 'services.json');
    fs.writeFileSync(file, 'not json{{{');
    assert.deepEqual(readUserState(file), {});
  });
});

describe('saved tabs', () => {
  it('round-trips and rejects bad rows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-tabs-'));
    const file = path.join(dir, 'tabs.json');
    writeSavedTabs(
      [{ port: 4320, urlPath: '/', urlQuery: '?x=1', mode: 'browser', title: ':4320' }],
      file,
    );
    assert.deepEqual(readSavedTabs(file), [
      { port: 4320, urlPath: '/', urlQuery: '?x=1', mode: 'browser', title: ':4320' },
    ]);
    fs.writeFileSync(file, JSON.stringify([{ port: 'x' }, { port: 1 }]));
    assert.deepEqual(readSavedTabs(file), []);
    assert.deepEqual(readSavedTabs(path.join(dir, 'missing.json')), []);
  });
});

describe('validatePort', () => {
  it('accepts any port 1-65535 with no deny list (plan v4 Q3)', () => {
    assert.equal(validatePort(4320), null);
    assert.equal(validatePort(3181), null);
    assert.equal(validatePort(22), null);
    assert.equal(validatePort(8096), null);
  });

  it('rejects out-of-range ports', () => {
    assert.ok(validatePort(0));
    assert.ok(validatePort(70000));
    assert.ok(validatePort(NaN));
  });
});

describe('path query', () => {
  it('splits path and query', () => {
    assert.deepEqual(splitPathQuery('/a?b=1'), { urlPath: '/a', urlQuery: '?b=1' });
    assert.deepEqual(splitPathQuery('/a'), { urlPath: '/a', urlQuery: '' });
    assert.deepEqual(splitPathQuery(''), { urlPath: '/', urlQuery: '' });
  });

  it('joins path and query, keys tabs without the query', () => {
    assert.equal(fullPath('/a', '?b=1'), '/a?b=1');
    assert.equal(fullPath('/a'), '/a');
    assert.equal(tabKey(4320, '/a'), '4320/a');
    assert.equal(tabKey(4320, '/a', '?b=1'), '4320/a?b=1');
  });
});

describe('downloads', () => {
  it('joins the config base', () => {
    assert.equal(
      downloadsDir('/tmp/xdg'),
      path.join('/tmp/xdg', 'vscode-services', 'downloads'),
    );
  });

  it('sanitizes file names', () => {
    assert.equal(sanitizeDownloadName('/a/b/report.pdf'), 'report.pdf');
    assert.equal(sanitizeDownloadName('..\\..\\evil.exe'), 'evil.exe');
    assert.equal(sanitizeDownloadName('...'), 'download');
    assert.equal(sanitizeDownloadName(''), 'download');
    assert.equal(sanitizeDownloadName('b?c:d*.txt'), 'b_c_d_.txt');
  });
});

describe('portalDir', () => {
  const withPortalDir = (value: string, fn: () => void) => {
    const saved = process.env.SERVICES_PORTAL_DIR;
    process.env.SERVICES_PORTAL_DIR = value;
    try {
      fn();
    } finally {
      if (saved === undefined) {
        delete process.env.SERVICES_PORTAL_DIR;
      } else {
        process.env.SERVICES_PORTAL_DIR = saved;
      }
    }
  };

  it('reads the configured registry and maps every row', () => {
    const portal = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-'));
    fs.writeFileSync(
      path.join(portal, 'services.tsv'),
      'dsh-x\t3181\tDSH\tDSH-X\t\t/\nfreebuff\t4320\tAgents\tFreebuff\t\t/\n',
    );
    withPortalDir(portal, () => {
      assert.equal(portalDir(), portal);
      assert.equal(servicesFile(), path.join(portal, 'services.tsv'));
      assert.deepEqual(
        loadServices().map((s) => `${s.name}:${s.port}:${s.group}`),
        ['dsh-x:3181:DSH', 'freebuff:4320:Agents'],
      );
    });
  });

  it('falls back to a workspace folder holding portal/', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
    fs.mkdirSync(path.join(workspace, 'portal'));
    fs.writeFileSync(path.join(workspace, 'portal', 'services.tsv'), '');
    withPortalDir('/does-not-exist', () => {
      // The live portal is checked before workspace hints; skip the
      // assertion on the host's own deployment and check ordering instead.
      const dirs = portalDirCandidates([workspace]);
      assert.ok(dirs.includes(path.join(workspace, 'portal')));
      assert.equal(dirs[0], '/does-not-exist');
      assert.ok(dirs.indexOf('/does-not-exist') < dirs.indexOf(path.join(workspace, 'portal')));
    });
  });
});

describe('resolveLocalTarget', () => {
  it('keeps a full local http URL', () => {
    assert.equal(
      resolveLocalTarget('http://localhost:8080/app?x=1'),
      'http://localhost:8080/app?x=1',
    );
    assert.equal(
      resolveLocalTarget('http://127.0.0.1:3000/'),
      'http://localhost:3000/',
    );
    // ::1 is a local address but not a LOCAL_HOSTS entry yet, so it is
    // refused rather than silently treated as the editor server.
    assert.equal(resolveLocalTarget('http://[::1]:8080/'), null);
  });

  it('completes a bare port or a bare path', () => {
    assert.equal(resolveLocalTarget('4320'), 'http://localhost:4320/');
    assert.equal(resolveLocalTarget('4320', 4320), 'http://localhost:4320/');
    assert.equal(resolveLocalTarget('/app/?x=1', 8096), 'http://localhost:8096/app/?x=1');
  });

  it('completes a scheme-less host and a bare host', () => {
    assert.equal(resolveLocalTarget('localhost:8080'), 'http://localhost:8080/');
    // 10.88.0.1 is the podman bridge, a different binding: keep it.
    assert.equal(resolveLocalTarget('10.88.0.1:3800/'), 'http://10.88.0.1:3800/');
  });

  it('refuses non-local and non-http targets', () => {
    assert.equal(resolveLocalTarget('http://example.com/'), null);
    assert.equal(resolveLocalTarget('https://code.ddvnguyen.com/'), null);
    assert.equal(resolveLocalTarget('file:///etc/passwd'), null);
    assert.equal(resolveLocalTarget('javascript:alert(1)'), null);
    assert.equal(resolveLocalTarget('not a url'), null);
    assert.equal(resolveLocalTarget('/only/path'), null);
    assert.equal(resolveLocalTarget('   '), null);
  });

  it('treats local hostnames as local', () => {
    assert.equal(isLocalHostname('localhost'), true);
    assert.equal(isLocalHostname('127.0.0.1'), true);
    assert.equal(isLocalHostname('10.88.0.1'), true);
    assert.equal(isLocalHostname('code.ddvnguyen.com'), false);
    assert.equal(isLocalUrl('http://localhost:1/'), true);
    assert.equal(isLocalUrl('https://localhost:1/'), false);
    assert.equal(isLocalUrl('http://example.com/'), false);
  });
});
