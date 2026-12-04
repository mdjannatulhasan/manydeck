import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { makeHarness, type Harness } from './helpers.js';

const freePort = (): Promise<number> =>
  new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });

/** A request as `tailscale serve` forwards it: the Tailscale name in Host, the browser's https origin in Origin. */
const send = (port: number, host: string, origin: string, token: string): Promise<number> =>
  new Promise((res, rej) => {
    const r = request({ host: '127.0.0.1', port, method: 'PATCH', path: '/api/settings', headers: { host, origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (x) => {
      x.resume();
      res(x.statusCode ?? 0);
    });
    r.on('error', rej);
    r.end('{}');
  });

describe('remote access through tailscale serve', () => {
  const name = 'mac.tail0000.ts.net';
  const token = 'a'.repeat(48);
  let h: Harness;
  let port: number;
  beforeAll(async () => {
    port = await freePort();
    const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'mdremote-')));
    mkdirSync(join(tmpRoot, 'mdhome'), { recursive: true });
    writeFileSync(join(tmpRoot, 'mdhome', 'remote.json'), JSON.stringify({ origin: `https://${name}`, port, token }));
    h = await makeHarness('pty', { tmpRoot });
  });
  afterAll(async () => {
    await h.cleanup();
  });

  it('keeps the port and token across restarts, so a bookmarked link on the phone keeps working', async () => {
    expect(h.srv.port).toBe(port);
    expect(h.srv.token).toBe(token);
    await h.restart();
    expect(h.srv.port).toBe(port);
    expect(h.srv.token).toBe(token);
  });

  it('accepts the Tailscale name and origin, and still rejects any other host or origin', async () => {
    expect(await send(port, name, `https://${name}`, token)).not.toBe(403);
    expect(await send(port, 'evil.example', `https://${name}`, token)).toBe(403);
    expect(await send(port, name, 'https://evil.example', token)).toBe(403);
    expect(await send(port, name, `https://${name}`, 'wrong')).toBe(401);
  });

  it('opens the live terminal connection from the Tailscale origin', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`, { headers: { host: name }, origin: `https://${name}` });
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
      ws.once('unexpected-response', (_q, r) => rej(new Error(`status ${r.statusCode}`)));
    });
    ws.close();
  });
});
