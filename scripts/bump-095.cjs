const fs = require('node:fs');

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
pkg.version = '0.9.5';
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n', 'utf8');

let bridge = fs.readFileSync('client/bridge.js', 'utf8');
bridge = bridge.replace("version: '0.9.4'", "version: '0.9.5'");
fs.writeFileSync('client/bridge.js', bridge, 'utf8');

let readme = fs.readFileSync('README.md', 'utf8').replace(/\r\n/g, '\n');
readme = readme.replace(/当前版本[：:]\s*\**0\.9\.4\**/g, '当前版本：0.9.5');
const entry = [
  '### v0.9.5',
  '',
  '- **忘记密码的逃生门**：没配「信任的鼠标」白名单时，只要鼠标助手在运行、且最近 1 秒内',
  '  是一次**非注入**的真实硬件点击（LL 钩子会把 SendInput 标成 injected），也算一次恢复计数',
  '- 避免「设了密码 + 忘了密码 + 没配白名单」把自己锁在门外（此时改白名单也要密码）',
  '- 注入事件明确不计入，AI 仍然无法自己点满 10 次',
  ''
].join('\n');
if (!readme.includes('### v0.9.5')) readme = readme.replace('### v0.9.4', entry + '### v0.9.4');
fs.writeFileSync('README.md', readme, 'utf8');

try {
  fs.unlinkSync('scripts/patch-test-095.cjs');
  fs.unlinkSync('scripts/bump-094.cjs');
} catch (error) {
  /* ignore */
}
console.log('bumped to', pkg.version);
