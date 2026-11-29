const fs = require('fs');
const path = require('path');

const root = require('path').join(__dirname, '..');
const version = '0.8.4';

const pkgPath = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = version;
pkg.scripts.test = [
  'node test/smoke.mjs',
  'node test/cookies.mjs',
  'node test/security.mjs',
  'node test/hid.mjs',
  'node test/host-smoke.mjs',
  'node test/storage-real.mjs',
  'node test/persist-e2e.mjs'
].join(' && ');
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

const bridgePath = path.join(root, 'client', 'bridge.js');
const bridge = fs.readFileSync(bridgePath, 'utf8');
const nextBridge = bridge.replace(/version: '0\.8\.3'/, "version: '" + version + "'");
if (nextBridge === bridge) throw new Error('bridge.js version not replaced');
fs.writeFileSync(bridgePath, nextBridge, 'utf8');

for (const file of ['package.json', 'client/bridge.js']) {
  const bytes = fs.readFileSync(path.join(root, file));
  console.log(file, 'bom=' + (bytes[0] === 0xef), 'size=' + bytes.length);
}
console.log('version ->', version);

