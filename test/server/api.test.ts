import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectWs, makeHarness, waitFor, type Harness } from './helpers.js';

describe('REST: fs, templates, profiles, settings', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness('pty');
  });
  afterAll(async () => {
    await h.cleanup();
  });

  it('serves a file for viewing: images as images, markup as plain text, never a folder or a relative path', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const dir = join(h.home, 'view');
    mkdirSync(dir);
    writeFileSync(join(dir, 'shot one.png'), png);
    writeFileSync(join(dir, 'page.html'), '<script>alert(1)</script>');
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
    const get = (p: string) => fetch(`${h.base}/api/file?path=${encodeURIComponent(p)}`, { headers: { authorization: `Bearer ${h.srv.token}` } });
    const img = await get(join(dir, 'shot one.png'));
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await img.arrayBuffer())).toEqual(png);
    const page = await get(join(dir, 'page.html'));
    expect(page.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(page.headers.get('content-security-policy')).toBe('sandbox');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await get(join(dir, 'blob.bin'))).headers.get('content-disposition')).toMatch(/attachment/);
    // a folder is listed, with links that open its entries
    const listing = await get(dir);
    expect(listing.status).toBe(200);
    const html = await listing.text();
    expect(html).toContain('>shot one.png</a>');
    expect(html).toMatch(/href="\/api\/file\?path=[^"]*shot\+one\.png[^"]*&amp;sig=/);
    expect(html).toContain('page.html');
    // a relative path without a session is not resolved; a missing file shows its nearest existing folder
    expect((await get('shot one.png')).status).toBe(404);
    const missing = await get(join(dir, 'gone', 'deeper', 'missing.png'));
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('Showing the nearest folder');
    const head = await fetch(`${h.base}/api/file?path=${encodeURIComponent(join(dir, 'missing.png'))}`, { method: 'HEAD', headers: { authorization: `Bearer ${h.srv.token}` } });
    expect(head.status).toBe(404);
    const anon = await fetch(`${h.base}/api/file?path=${encodeURIComponent(join(dir, 'page.html'))}`);
    expect(anon.status).toBe(401);
  });

  it('signed file links open one path without a cookie, and cannot be altered or reused after they expire', async () => {
    const dir = join(h.home, 'signed');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'secret a');
    writeFileSync(join(dir, 'b.txt'), 'secret b');
    writeFileSync(join(dir, 'sub', 'c.txt'), 'secret c');
    const { url } = (await h.api('POST', '/api/file-link', { path: join(dir, 'a.txt') })).body as { url: string };
    const anon = (u: string) => fetch(h.base + u); // no cookie, no token: like a new tab in Brave
    const ok = await anon(url);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('secret a');
    // another path with the same signature, or a later expiry, is refused
    expect((await anon(url.replace(encodeURIComponent(join(dir, 'a.txt')), encodeURIComponent(join(dir, 'b.txt'))))).status).toBe(401);
    expect((await anon(url.replace(/exp=\d+/, `exp=${Date.now() + 9e9}`))).status).toBe(401);
    expect((await anon('/api/file?path=' + encodeURIComponent(join(dir, 'a.txt')))).status).toBe(401);
    // an expired link is refused
    const { signFileLink } = await import('../../src/server/app.js');
    expect((await anon(signFileLink(h.srv.token, join(dir, 'a.txt'), '', Date.now() - 2 * 3600_000))).status).toBe(401);
    // a folder listing links its entries with their own signatures, which open without a cookie
    const { url: folderUrl } = (await h.api('POST', '/api/file-link', { path: dir })).body as { url: string };
    const html = await (await anon(folderUrl)).text();
    const sub = /href="([^"]*sub[^"]*)"/.exec(html)![1]!.replace(/&amp;/g, '&');
    const subHtml = await (await anon(sub)).text();
    const c = /href="([^"]*c\.txt[^"]*)"/.exec(subHtml)![1]!.replace(/&amp;/g, '&');
    expect(await (await anon(c)).text()).toBe('secret c');
    // asking for a link needs the login
    expect((await fetch(h.base + '/api/file-link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"path":"/etc/hosts"}' })).status).toBe(401);
  });

  it('lists directories first, reports parent/home/recents', async () => {
    mkdirSync(join(h.work, 'b-dir'));
    mkdirSync(join(h.work, 'a-dir'));
    mkdirSync(join(h.work, '.hidden-dir'));
    writeFileSync(join(h.work, 'file.txt'), 'x');
    const l = await h.get(`/api/fs?path=${encodeURIComponent(h.work)}`);
    expect(l.path).toBe(h.work);
    expect(l.home).toBe(h.home);
    expect(l.parent).toBe(join(h.work, '..').replace(/\\$/, ''));
    expect(l.entries.map((e: { name: string }) => e.name)).toEqual(['.hidden-dir', 'a-dir', 'b-dir', 'file.txt']);
    expect(l.entries.map((e: { isDir: boolean }) => e.isDir)).toEqual([true, true, true, false]);
    expect(l.recents).toEqual([]);
    // default path is the home dir
    expect((await h.get('/api/fs')).path).toBe(h.home);
    expect((await h.api('GET', '/api/fs?path=/definitely/missing/dir')).status).toBe(404);
    expect((await h.api('GET', `/api/fs?path=${encodeURIComponent(join(h.work, 'file.txt'))}`)).status).toBe(400);
  });

  it('mkdir creates nested directories', async () => {
    const p = join(h.work, 'new', 'nested');
    const r = await h.api('POST', '/api/fs/mkdir', { path: p });
    expect(r.status).toBe(201);
    const l = await h.get(`/api/fs?path=${encodeURIComponent(join(h.work, 'new'))}`);
    expect(l.entries).toEqual([{ name: 'nested', isDir: true }]);
    expect((await h.api('POST', '/api/fs/mkdir', {})).status).toBe(400);
  });

  it('templates CRUD persists to config.json and notifies WS clients', async () => {
    const c = await connectWs(h);
    expect(await h.get('/api/templates')).toEqual([]);
    const created = await h.api('POST', '/api/templates', { name: 'Review', text: 'Please review the diff' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    await c.waitForAny((m) => m.t === 'templates' && m.templates.length === 1);
    const patched = await h.api('PATCH', `/api/templates/${id}`, { text: 'Please review carefully' });
    expect(patched.body).toMatchObject({ id, name: 'Review', text: 'Please review carefully' });
    expect((await h.get('/api/state')).templates).toHaveLength(1);
    expect((await h.api('POST', '/api/templates', { name: '' })).status).toBe(400);
    h.srv.config.flush();
    const { readFileSync } = await import('node:fs');
    const cfg = JSON.parse(readFileSync(join(h.mdHome, 'config.json'), 'utf8'));
    expect(cfg.templates[0].text).toBe('Please review carefully');
    expect((await h.api('DELETE', `/api/templates/${id}`)).status).toBe(200);
    expect((await h.api('DELETE', `/api/templates/${id}`)).status).toBe(404);
    expect(await h.get('/api/templates')).toEqual([]);
    c.close();
  });

  it('manual profiles: add, patch, hide/delete, rescan keeps edits', async () => {
    const added = await h.api('POST', '/api/profiles', { name: 'My Tool', command: 'sh', args: ['-c', 'cat'], env: { A: '1' } });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ id: 'my-tool', source: 'manual', tool: 'custom', args: ['-c', 'cat'], env: { A: '1' } });
    expect(added.body.color).toMatch(/^#/);
    const patched = await h.api('PATCH', '/api/profiles/my-tool', { name: 'Renamed', color: '#123456', hidden: true });
    expect(patched.body).toMatchObject({ name: 'Renamed', color: '#123456', hidden: true });
    const rescanned = await h.api('POST', '/api/profiles/rescan');
    expect(rescanned.status).toBe(200);
    expect(rescanned.body.find((p: { id: string }) => p.id === 'my-tool')).toMatchObject({ name: 'Renamed', hidden: true });
    expect((await h.api('DELETE', '/api/profiles/my-tool')).status).toBe(200);
    expect((await h.get('/api/state')).profiles.find((p: { id: string }) => p.id === 'my-tool')).toBeUndefined();
    expect((await h.api('PATCH', '/api/profiles/nope', { name: 'x' })).status).toBe(404);
    expect((await h.api('POST', '/api/profiles', { name: 'no command' })).status).toBe(400);
  });

  it('claude profile hooks install/uninstall touch only the configured dir', async () => {
    const dir = join(h.tmpRoot, 'claude-fake');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ theme: 'dark' }));
    const p = await h.api('POST', '/api/profiles', { name: 'Claude Fake', command: 'claude', tool: 'claude', configDir: dir, env: { CLAUDE_CONFIG_DIR: dir } });
    expect(p.status).toBe(201);
    const on = await h.api('POST', `/api/profiles/${p.body.id}/hooks`);
    expect(on.status).toBe(200);
    expect(on.body.hooksInstalled).toBe(true);
    const { readFileSync } = await import('node:fs');
    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
    expect(settings.theme).toBe('dark');
    expect(JSON.stringify(settings.hooks)).toContain('hook.cjs');
    expect(JSON.stringify(settings.hooks)).toContain(h.mdHome.replace(/\\/g, '/')); // forward slashes on Windows
    const off = await h.api('DELETE', `/api/profiles/${p.body.id}/hooks`);
    expect(off.body.hooksInstalled).toBe(false);
    // non-claude profile
    const other = await h.api('POST', '/api/profiles', { name: 'Other', command: 'sh' });
    expect((await h.api('POST', `/api/profiles/${other.body.id}/hooks`)).status).toBe(400);
  });

  it('history endpoint returns [] for non-claude and lists claude transcripts', async () => {
    const dir = join(h.tmpRoot, 'claude-hist');
    const proj = join(dir, 'projects', '-tmp-proj');
    mkdirSync(proj, { recursive: true });
    writeFileSync(
      join(proj, 'abc-123.jsonl'),
      JSON.stringify({ type: 'user', sessionId: 'abc-123', cwd: '/tmp/proj', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hello history' } }) + '\n',
    );
    const p = await h.api('POST', '/api/profiles', { name: 'Hist', command: 'claude', tool: 'claude', configDir: dir });
    const hist = await h.api('GET', `/api/profiles/${p.body.id}/history`);
    expect(hist.status).toBe(200);
    expect(Array.isArray(hist.body)).toBe(true);
    const gen = await h.api('POST', '/api/profiles', { name: 'Gen', command: 'sh' });
    expect((await h.api('GET', `/api/profiles/${gen.body.id}/history`)).body).toEqual([]);
  });

  it('settings patch only accepts known boolean keys and broadcasts', async () => {
    const c = await connectWs(h);
    // the alias wrap is installed automatically at start; it cannot be flipped through a settings patch
    const r = await h.api('PATCH', '/api/settings', { sound: false, bogus: 1, shellWrapInstalled: false });
    expect(r.body).toMatchObject({ sound: false, shellWrapInstalled: true, autoInstallShellWrap: true });
    expect(r.body.bogus).toBeUndefined();
    await c.waitForAny((m) => m.t === 'settings' && m.settings.sound === false);
    c.close();
  });

  it('shell wrap install/uninstall only touches the fake home', async () => {
    const rc = join(h.home, '.bashrc');
    writeFileSync(rc, '# my bashrc\nalias ll="ls -l"\n');
    const on = await h.api('POST', '/api/shell-wrap');
    expect(on.status).toBe(200);
    expect(on.body.settings.shellWrapInstalled).toBe(true);
    const { readFileSync, existsSync } = await import('node:fs');
    expect(readFileSync(rc, 'utf8')).toContain('manydeck');
    expect(existsSync(join(h.mdHome, 'shell-init.sh'))).toBe(true);
    const off = await h.api('DELETE', '/api/shell-wrap');
    expect(off.status).toBe(200);
    expect(readFileSync(rc, 'utf8')).not.toContain('>>> manydeck');
    expect(readFileSync(rc, 'utf8')).toContain('alias ll');
  });

  it('recents track used cwds and unknown routes 404', async () => {
    const id = await h.createBashProfile();
    const s = await h.createSession(id);
    await waitFor(async () => (await h.get('/api/fs')).recents.includes(h.work), 3000, 'recents');
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
    expect((await h.api('GET', '/api/nope')).status).toBe(404);
    expect((await h.api('GET', '/api/sessions/ghost/chat')).status).toBe(404);
  }, 20000);

  it('chat endpoint is empty without a transcript', async () => {
    const id = await h.createBashProfile();
    const s = await h.createSession(id);
    expect(await h.get(`/api/sessions/${s.id}/chat?after=0`)).toEqual({ messages: [], nextLine: 0 });
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 20000);
});

describe('REST: log startLine', () => {
  let h2: Harness;
  beforeAll(async () => {
    h2 = await makeHarness('pty');
  });
  afterAll(async () => {
    await h2.cleanup();
  });

  it('GET /log returns {lines,startLine}: startLine is the 1-based number of lines[0], consistent with search hits', async () => {
    const id = await h2.createBashProfile();
    const s = await h2.createSession(id);
    for (const n of [1, 2, 3, 4, 5, 6]) await h2.api('POST', `/api/sessions/${s.id}/input`, { text: `echo LINE_${n}` });
    await waitFor(async () => (await h2.get(`/api/sessions/${s.id}/log?tail=0`)).lines.some((l: string) => l.trim() === 'LINE_6'), 8000, 'output');
    const all = await h2.get(`/api/sessions/${s.id}/log?tail=0`);
    expect(all.startLine).toBe(1);
    const tail = await h2.get(`/api/sessions/${s.id}/log?tail=3`);
    expect(tail.lines).toHaveLength(3);
    expect(tail.startLine).toBe(all.lines.length - 2);
    expect(tail.lines).toEqual(all.lines.slice(-3));
    const hits = await h2.get('/api/search?q=LINE_4');
    const hit = hits.find((x: { text: string }) => x.text.trim() === 'LINE_4');
    expect(hit).toBeTruthy();
    expect(all.lines[hit.line - all.startLine]).toBe(hit.text);
  });
});
