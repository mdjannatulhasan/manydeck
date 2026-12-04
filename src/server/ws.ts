import type { Server as HttpServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { ClientMsg, ServerMsg } from '../shared/types.js';
import { allowedHosts, allowedOrigins, tokenFromRequest, type AppDeps, buildState } from './app.js';
import { randomToken, sleep, tokenEquals, errMsg } from './util.js';

export type BroadcastFn = (msg: ServerMsg) => void;

interface Sub {
  queue: string[] | null; // buffered output while the replay is being prepared
}

interface Client {
  id: string;
  ws: WebSocket;
  subs: Map<string, Sub>;
}

const MAX_BUFFERED = 32 * 1024 * 1024;

export interface WsHub {
  broadcast: BroadcastFn;
  close(): void;
}

export function attachWebSocket(server: HttpServer, d: () => AppDeps): WsHub {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  const clients = new Set<Client>();

  const send = (c: Client, msg: ServerMsg): void => {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount > MAX_BUFFERED) {
      c.ws.terminate();
      return;
    }
    c.ws.send(JSON.stringify(msg));
  };

  const broadcast: BroadcastFn = (msg) => {
    for (const c of clients) send(c, msg);
  };

  const deps = (): AppDeps => d();

  const m = (): AppDeps['manager'] => deps().manager;

  server.on('upgrade', (req, socket, head) => {
    const dep = deps();
    const reject = (code: number, text: string): void => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://x').pathname;
    } catch {
      reject(400, 'Bad Request');
      return;
    }
    if (pathname !== '/ws') {
      reject(404, 'Not Found');
      return;
    }
    const host = req.headers.host?.toLowerCase();
    if (!host || !allowedHosts(dep.getPort(), dep.extraOrigins).has(host)) {
      reject(403, 'Forbidden');
      return;
    }
    const origin = req.headers.origin;
    if (origin && !allowedOrigins(dep.getPort(), dep.extraOrigins).has(origin)) {
      reject(403, 'Forbidden');
      return;
    }
    const { token } = tokenFromRequest(req);
    if (!tokenEquals(token, dep.token)) {
      reject(401, 'Unauthorized');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    const client: Client = { id: randomToken(6), ws, subs: new Map() };
    clients.add(client);
    send(client, { t: 'state', state: buildState(deps()) });

    ws.on('message', (raw) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(raw.toString()) as ClientMsg;
      } catch {
        return;
      }
      void handle(client, msg).catch((e) => console.error('[manydeck] ws handler error:', errMsg(e)));
    });
    ws.on('close', () => {
      clients.delete(client);
      m().clientGone(client.id);
    });
    ws.on('error', () => {
      /* close follows */
    });
  });

  /** Sends the session's screen and scrollback, then the output that arrived meanwhile. False if superseded. */
  async function replay(c: Client, sessionId: string, sub: Sub): Promise<boolean> {
    const snap = await m().snapshot(sessionId);
    if (!clients.has(c) || c.subs.get(sessionId) !== sub) return false;
    send(c, { t: 'replay', sessionId, data: snap, ...m().size(sessionId) });
    for (const q of sub.queue ?? []) send(c, { t: 'output', sessionId, data: q });
    sub.queue = null;
    return true;
  }

  async function handle(c: Client, msg: ClientMsg): Promise<void> {
    const mgr = m();
    switch (msg.t) {
      case 'attach': {
        const session = mgr.get(msg.sessionId);
        if (!session) return;
        if (msg.cols > 0 && msg.rows > 0) {
          await mgr.resize(msg.sessionId, msg.cols, msg.rows);
          if (session.backend === 'tmux') await sleep(60); // let tmux apply the new size before snapshotting
        }
        // output written before the snapshot is in it: send it to the other terminals now, not to this one after it
        mgr.flushOutput(msg.sessionId);
        const sub: Sub = { queue: [] };
        c.subs.set(msg.sessionId, sub);
        if (!(await replay(c, msg.sessionId, sub))) return;
        await mgr.chatSubscribe(c.id, msg.sessionId);
        return;
      }
      case 'detach':
        c.subs.delete(msg.sessionId);
        mgr.chatUnsubscribe(c.id, msg.sessionId);
        return;
      case 'input':
        if (typeof msg.data === 'string') mgr.writeRaw(msg.sessionId, msg.data);
        return;
      case 'resize':
        await mgr.resize(msg.sessionId, msg.cols, msg.rows);
        return;
      case 'focus':
        mgr.setFocus(c.id, msg.sessionId ?? null);
        return;
    }
  }

  // wiring is deferred until the manager exists (d() resolves lazily)
  const wire = (): void => {
    const mgr = m();
    mgr.on('session', (session) => broadcast({ t: 'session', session }));
    mgr.on('removed', (id: string) => {
      broadcast({ t: 'session-removed', id });
      for (const c of clients) c.subs.delete(id);
    });
    mgr.on('size', (sessionId: string, cols: number, rows: number) => {
      for (const c of clients) if (c.subs.has(sessionId)) send(c, { t: 'size', sessionId, cols, rows });
    });
    mgr.on('output', (sessionId: string, data: string) => {
      for (const c of clients) {
        const sub = c.subs.get(sessionId);
        if (!sub) continue;
        if (sub.queue) sub.queue.push(data);
        else send(c, { t: 'output', sessionId, data });
      }
    });
    mgr.on('chat', (clientId: string, sessionId: string, messages, reset: boolean) => {
      for (const c of clients) {
        if (c.id === clientId && c.subs.has(sessionId)) send(c, { t: 'chat', sessionId, messages, ...(reset ? { reset: true } : {}) });
      }
    });
  };
  wire();

  return {
    broadcast,
    close() {
      for (const c of clients) c.ws.terminate();
      clients.clear();
      wss.close();
    },
  };
}
