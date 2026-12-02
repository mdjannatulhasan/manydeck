// Builds the web UI into dist/web. Installs web/ dependencies first when missing.
// Cross-platform: no shell-specific syntax.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'web');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(args) {
  const r = spawnSync(npm, args, { cwd: web, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status ?? 1);
}

if (!existsSync(join(web, 'node_modules', 'vite'))) {
  console.log('[build-web] installing web dependencies');
  run([existsSync(join(web, 'package-lock.json')) ? 'ci' : 'install', '--no-audit', '--no-fund', '--dry-run=false']); // dry-run=false: `npm pack --dry-run` would otherwise make this install a no-op
}
run(['run', 'build']);
