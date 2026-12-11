import { build } from 'esbuild';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve('.');
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });

console.log('[1/5] esbuild bundle…');
await build({
  entryPoints: [path.join(root, 'src/main.js')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(dist, 'app.cjs'),
  loader: { '.html': 'text', '.ps1': 'text' },
  logLevel: 'info',
});

console.log('[2/5] sea config…');
const seaCfg = {
  main: path.join(dist, 'app.cjs'),
  output: path.join(dist, 'sea.blob'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
};
fs.writeFileSync(path.join(dist, 'sea-config.json'), JSON.stringify(seaCfg, null, 2));

console.log('[3/5] generate blob…');
execFileSync(process.execPath, ['--experimental-sea-config', path.join(dist, 'sea-config.json')], { stdio: 'inherit' });

console.log('[4/5] copy node.exe → ZhsMastery.exe');
const exe = path.join(dist, 'ZhsMastery.exe');
fs.copyFileSync(process.execPath, exe);

console.log('[5/5] inject blob with postject…');
const postject = path.join(root, 'node_modules', 'postject', 'dist', 'cli.js');
execFileSync(process.execPath, [
  postject, exe, 'NODE_SEA_BLOB', path.join(dist, 'sea.blob'),
  '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
], { stdio: 'inherit' });

console.log('DONE ->', exe, (fs.statSync(exe).size / 1024 / 1024).toFixed(1) + ' MB');
