// cdp.ts — minimal CDP client over --remote-debugging-pipe.
//
// Chromium's pipe transport frames each JSON message with a trailing NUL
// byte on fds 3 (our writes) / 4 (chromium's writes). No TCP port is opened,
// which is the whole point: slice-1 acceptance allows no new listening port.

import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
  sessionId?: string;
}

const NUL = 0x00;

export class PipeTransport extends EventEmitter {
  private buf = Buffer.alloc(0);

  // Chromium pipe convention: WE write commands to fd 3 and read
  // responses/events from fd 4 (spawn stdio[3] = writable, stdio[4] =
  // readable). Reversing them hangs the handshake with no error.
  constructor(
    private readonly writable: NodeJS.WritableStream,
    readable: NodeJS.ReadableStream,
  ) {
    super();
    readable.on('data', (chunk: Buffer) => this.onData(chunk));
    readable.on('close', () => this.emit('close'));
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const at = this.buf.indexOf(NUL);
      if (at < 0) {
        return;
      }
      const raw = this.buf.subarray(0, at).toString('utf8');
      this.buf = this.buf.subarray(at + 1);
      if (!raw.trim()) {
        continue;
      }
      try {
        this.emit('message', JSON.parse(raw) as CdpMessage);
      } catch (err) {
        this.emit('error', err);
      }
    }
  }

  send(msg: CdpMessage): void {
    this.writable.write(JSON.stringify(msg) + '\0');
  }
}

export interface LaunchOptions {
  binary: string;
  profileDir: string;
  width: number;
  height: number;
  extraArgs?: string[];
}

/** Spawn headless chromium with a private pipe; resolves when the browser
 *  session target is attached. Caller owns the child process. */
export function launchPipeBrowser(
  opts: LaunchOptions,
): Promise<{ child: ChildProcess; transport: PipeTransport }> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(opts.profileDir, { recursive: true });
    const args = [
      '--headless',
      '--remote-debugging-pipe',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      `--user-data-dir=${opts.profileDir}`,
      `--window-size=${opts.width},${opts.height}`,
      ...(opts.extraArgs ?? []),
      'about:blank',
    ];
    let child: ChildProcess;
    try {
      child = spawn(opts.binary, args, {
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('chromium pipe handshake timed out'));
    }, 20000);
    const onError = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    child.once('error', onError);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`chromium exited before handshake (code ${code})`));
    });
    // Pipe direction (verified against chrome 159): our stdio[3] is the
    // writable side (chromium reads commands on its fd 3), our stdio[4]
    // is the readable side (chromium writes responses on its fd 4).
    const writable = child.stdio[3];
    const readable = child.stdio[4];
    if (!readable || !writable || !('on' in readable) || !('write' in writable)) {
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(new Error('chromium did not expose pipe fds 3/4'));
      return;
    }
    const transport = new PipeTransport(
      writable as NodeJS.WritableStream,
      readable as NodeJS.ReadableStream,
    );
    // Handshake: Target.getBrowserContexts proves the pipe speaks CDP.
    const session = new CdpSession(transport);
    session
      .send('Target.getBrowserContexts')
      .then(() => {
        clearTimeout(timer);
        child.off('error', onError);
        session.dispose();
        resolve({ child, transport });
      })
      .catch((err) => {
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(err);
      });
  });
}

let nextSessionId = 1;

/** Single CDP session (browser-level; page sessions attach via sessionId). */
export class CdpSession {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  private readonly key = nextSessionId++;
  readonly events = new EventEmitter();

  constructor(private readonly transport: PipeTransport) {
    transport.on('message', (msg: CdpMessage) => this.onMessage(msg));
  }

  /** Detach listener only; transport stays shared with other sessions. */
  dispose(): void {
    this.transport.removeAllListeners('message');
    for (const [, p] of this.pending) {
      p.reject(new Error('session disposed'));
    }
    this.pending.clear();
  }

  private onMessage(msg: CdpMessage): void {
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) {
        return;
      }
      this.pending.delete(msg.id);
      if (msg.error) {
        p.reject(new Error(msg.error.message || 'CDP error'));
      } else {
        p.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method) {
      this.events.emit('event', msg);
      this.events.emit(msg.method, msg.params ?? {}, msg.sessionId);
    }
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const msg: CdpMessage = { id, method, params };
      if (sessionId) {
        msg.sessionId = sessionId;
      }
      try {
        this.transport.send(msg);
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }
}

/** Returned sessionId routes later sends via CdpSession.send(..., sessionId). */
export async function attachToPageTarget(
  session: CdpSession,
  targetId: string,
): Promise<string> {
  const res = await session.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  if (typeof res.sessionId !== 'string') {
    throw new Error('attachToTarget returned no sessionId');
  }
  return res.sessionId;
}
