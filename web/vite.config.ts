import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/*
 * Dev against the real server (`npm run dev:web` from the repo root, or `npm --prefix web run dev`):
 *   1. terminal A:  MANYDECK_DEV_ORIGINS=http://localhost:5173 manydeck start --no-open --port 4777
 *   2. terminal B:  npm --prefix web run dev      then open http://localhost:5173/
 * The proxy reads the running server's port + token from $MANYDECK_HOME/server.json (default ~/.manydeck) and
 * adds the token as a Bearer header to /api and /ws, so no `?token=` visit is needed. Override with
 * MANYDECK_API=http://127.0.0.1:<port> and MANYDECK_TOKEN=<token>.
 * MANYDECK_DEV_ORIGINS on the server is required: the browser's Origin is the Vite dev server.
 */
function serverInfo(): { port?: number; token?: string } {
  try {
    const home = process.env.MANYDECK_HOME || join(homedir(), '.manydeck');
    return JSON.parse(readFileSync(join(home, 'server.json'), 'utf8'));
  } catch {
    return {};
  }
}
const info = serverInfo();
const target = process.env.MANYDECK_API || `http://127.0.0.1:${info.port ?? 4777}`;
const token = process.env.MANYDECK_TOKEN || info.token;

const proxyOpts = (ws: boolean) => ({
  target,
  changeOrigin: true,
  ws,
  configure: (proxy: { on: (ev: string, cb: (req: { setHeader(k: string, v: string): void }) => void) => void }) => {
    const add = (req: { setHeader(k: string, v: string): void }) => { if (token) req.setHeader('authorization', `Bearer ${token}`); };
    proxy.on('proxyReq', add);
    proxy.on('proxyReqWs', add);
  },
});

export default defineConfig({
  plugins: [react()],
  base: './',
  resolve: { alias: { '@shared': fileURLToPath(new URL('../src/shared', import.meta.url)) } },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  server: {
    port: 5173,
    proxy: { '/api': proxyOpts(false), '/ws': proxyOpts(true) },
  },
  preview: {
    port: 5174,
    proxy: { '/api': proxyOpts(false), '/ws': proxyOpts(true) },
  },
});
