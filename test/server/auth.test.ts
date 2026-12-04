import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { makeHarness, type Harness } from './helpers.js';

describe('auth and request guards', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness('pty');
  });
  afterAll(async () => {
    await h.cleanup();
  });

  it('rejects API calls without a token', async () => {
    const r = await fetch(`${h.base}/api/state`);
    expect(r.status).toBe(401);
    const r2 = await fetch(`${h.base}/api/state`, { headers: { authorization: 'Bearer wrong' } });
    expect(r2.status).toBe(401);
    const r3 = await fetch(`${h.base}/`);
    expect(r3.status).toBe(401);
  });

  it('accepts Bearer, ?token= and cookie', async () => {
    expect((await fetch(`${h.base}/api/state`, { headers: h.headers })).status).toBe(200);
    expect((await fetch(`${h.base}/api/state?token=${h.srv.token}`)).status).toBe(200);
    expect((await fetch(`${h.base}/api/state`, { headers: { cookie: `md_token=${h.srv.token}` } })).status).toBe(200);
  });

  it('GET /?token= sets an HttpOnly SameSite=Lax cookie (kept on a link opened from another app) and redirects to /', async () => {
    const r = await fetch(`${h.base}/?token=${h.srv.token}`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/');
    const cookie = r.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`md_token=${h.srv.token}`);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    const page = await fetch(`${h.base}/`, { headers: { cookie: `md_token=${h.srv.token}` } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('manydeck');
  });

  it('rejects a foreign Host header (DNS rebinding) with 403', async () => {
    const http = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: h.srv.port, path: '/api/state', headers: { host: 'evil.example.com', authorization: `Bearer ${h.srv.token}` } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
    // localhost:<port> is fine
    const ok = await fetch(`http://localhost:${h.srv.port}/api/state`, { headers: h.headers }).catch(() => undefined);
    if (ok) expect(ok.status).toBe(200);
  });

  it('rejects cross-origin state-changing requests', async () => {
    const r = await h.api('POST', '/api/templates', { name: 'x', text: 'y' }, { origin: 'http://evil.example.com' });
    expect(r.status).toBe(403);
    const same = await h.api('POST', '/api/templates', { name: 'x', text: 'y' }, { origin: `http://127.0.0.1:${h.srv.port}` });
    expect(same.status).toBe(201);
  });

  it('hook endpoint needs the hook secret, not the token', async () => {
    const body = JSON.stringify({ sessionId: 'x', event: 'Stop', payload: {} });
    const headers = { 'content-type': 'application/json' };
    expect((await fetch(`${h.base}/api/hook`, { method: 'POST', headers, body })).status).toBe(401);
    expect((await fetch(`${h.base}/api/hook`, { method: 'POST', headers: { ...headers, ...h.headers }, body })).status).toBe(401);
    expect((await fetch(`${h.base}/api/hook`, { method: 'POST', headers: { ...headers, 'x-manydeck-hook': 'wrong' }, body })).status).toBe(401);
    const ok = await fetch(`${h.base}/api/hook`, { method: 'POST', headers: { ...headers, 'x-manydeck-hook': h.srv.hookSecret }, body });
    expect(ok.status).toBe(200);
    // the hook secret does not unlock the rest of the API
    expect((await fetch(`${h.base}/api/state`, { headers: { 'x-manydeck-hook': h.srv.hookSecret } })).status).toBe(401);
  });

  it('server.json is written with port, token, hookSecret, pid', async () => {
    const { readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const file = join(h.mdHome, 'server.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    expect(j).toMatchObject({ port: h.srv.port, token: h.srv.token, hookSecret: h.srv.hookSecret, pid: process.pid });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('WebSocket requires token, valid Host and Origin', async () => {
    const tryWs = (url: string, headers: Record<string, string> = {}): Promise<'open' | number> =>
      new Promise((resolve) => {
        const ws = new WebSocket(url, { headers });
        ws.on('open', () => {
          ws.close();
          resolve('open');
        });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('error', () => undefined);
      });
    expect(await tryWs(`ws://127.0.0.1:${h.srv.port}/ws`)).toBe(401);
    expect(await tryWs(`ws://127.0.0.1:${h.srv.port}/ws?token=bad`)).toBe(401);
    expect(await tryWs(`ws://127.0.0.1:${h.srv.port}/ws?token=${h.srv.token}`, { origin: 'http://evil.example.com' })).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${h.srv.port}/ws?token=${h.srv.token}`, { host: 'evil.example.com' })).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${h.srv.port}/ws?token=${h.srv.token}`, { origin: `http://127.0.0.1:${h.srv.port}` })).toBe('open');
    expect(await tryWs(`ws://127.0.0.1:${h.srv.port}/ws`, { cookie: `md_token=${h.srv.token}` })).toBe('open');
  });
});
