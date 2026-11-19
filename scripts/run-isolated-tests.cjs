// Linux release harness: only reviewed source/dependencies enter the sandbox.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const parent = '/tmp/opencode';
const parentStat = fs.lstatSync(parent);
if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw Error('unsafe sandbox parent');
const results = fs.mkdtempSync(path.join(parent, 'meridian-v280-release-'));
fs.chmodSync(results, 0o700);
const args = ['--die-with-parent', '--unshare-all', '--new-session', '--clearenv',
  '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
  '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
  '--tmpfs', '/tmp', '--tmpfs', '/work', '--tmpfs', '/home',
  '--setenv', 'PATH', '/runtime/bin:/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
  '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'TZ', 'UTC', '--chdir', '/work',
  '--bind', results, '/results'];
const dirs = new Set(['/', '/work']);
const hashes = [];
function ensure(dir) {
  if (dirs.has(dir)) return;
  ensure(path.dirname(dir)); args.push('--dir', dir); dirs.add(dir);
}
function mount(source, dest, fingerprint = false) {
  ensure(path.dirname(dest)); args.push('--ro-bind', source, dest);
  if (fingerprint) hashes.push({ path: path.relative(root, source),
    sha256: createHash('sha256').update(fs.readFileSync(source)).digest('hex') });
}
const forbidden = name => /^\.env|envrypt$|^(?:user-config|gmgn-config)\.json$|backup|^logs?(?:[.-]|$)/i.test(name);
const allowed = name => /\.(?:js|cjs|mjs|ts|tsx|json|md|css|html|sh|svg)$/.test(name) || name === '.gitignore';
function tree(source, dest) {
  for (const e of fs.readdirSync(source, { withFileTypes: true })) {
    if (e.isSymbolicLink() || forbidden(e.name) || ['node_modules', 'dist', '.git'].includes(e.name)) continue;
    const src = path.join(source, e.name), out = path.join(dest, e.name);
    if (e.isDirectory()) tree(src, out);
    else if (e.isFile() && allowed(e.name)) mount(src, out, true);
  }
}
for (const e of fs.readdirSync(root, { withFileTypes: true })) {
  if (e.isFile() && !forbidden(e.name) && (/\.(?:js|cjs|mjs|sh)$/.test(e.name)
    || ['package.json', 'package-lock.json', '.gitignore', 'CLAUDE.md'].includes(e.name)
    || /\.example\.json$/.test(e.name))) mount(path.join(root, e.name), `/work/${e.name}`, true);
}
for (const name of ['test', 'tools', 'utils', 'scripts', 'fixtures', 'prds', 'docs', 'dashboard']) {
  tree(path.join(root, name), `/work/${name}`);
}
for (const name of ['node_modules', 'dashboard/node_modules']) mount(path.join(root, name), `/work/${name}`);
// Vite bundles its config into this cache; keep only that cache writable/private.
args.push('--tmpfs', '/work/dashboard/node_modules/.vite-temp');
const node = fs.realpathSync(process.execPath);
mount(node, '/runtime/bin/node');
mount(path.resolve(path.dirname(node), '../lib/node_modules/npm'), '/runtime/lib/node_modules/npm');
args.push('--symlink', '../lib/node_modules/npm/bin/npm-cli.js', '/runtime/bin/npm');
fs.writeFileSync(path.join(results, 'source-hashes.json'), JSON.stringify(hashes, null, 2) + '\n');
console.log(`Isolated evidence: ${results}`);
const command = process.argv.slice(2);
const run = spawnSync('/usr/bin/bwrap', [...args, '--', '/runtime/bin/node',
  '/work/scripts/isolated-test-bootstrap.cjs', ...(command.length ? command : ['node', 'scripts/verify-v280.cjs'])],
{ stdio: 'inherit', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 1800000 });
const drift = hashes.filter(entry => createHash('sha256').update(fs.readFileSync(path.join(root, entry.path))).digest('hex') !== entry.sha256);
const status = { exit: run.status, signal: run.signal, error: run.error?.message ?? null, source_drift: drift.map(x => x.path) };
fs.writeFileSync(path.join(results, 'sandbox-result.json'), JSON.stringify(status, null, 2) + '\n');
console.log(JSON.stringify(status));
process.exitCode = run.status ?? 1;
