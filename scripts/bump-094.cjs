const fs = require('node:fs');

const pkgPath = 'package.json';
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = '0.9.4';
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

const bridgePath = 'client/bridge.js';
let bridge = fs.readFileSync(bridgePath, 'utf8');
bridge = bridge.replace(/version: '0\.9\.3'/, "version: '0.9.4'");
fs.writeFileSync(bridgePath, bridge, 'utf8');

const readmePath = 'README.md';
let readme = fs.readFileSync(readmePath, 'utf8').replace(/\r\n/g, '\n');
readme = readme.replace(/当前版本[：:]\s*\**0\.9\.3\**/g, '当前版本：0.9.4');

const entry = `### v0.9.4

- **改「信任的鼠标」要审批密码**：设了密码之后，\`set_trusted_devices\`（换一只鼠标、
  或清空成「不限制」）都必须带正确密码，否则直接拒绝（\`grid-ui/bad-password\`）。
  不加这道锁的话，页面可以先把自己替换成「信任鼠标」，把自动检测档绕过去。
- 设置面板「信任的鼠标」下面多一个密码输入框（设了密码才显示），选错密码会恢复原选择并提示。
- 测试新增第 [13] 节「改信任鼠标要审批密码」5 项。

`;
if (!readme.includes('### v0.9.4')) {
  readme = readme.replace('### v0.9.3', entry + '### v0.9.3');
}
fs.writeFileSync(readmePath, readme, 'utf8');

for (const name of ['patch-test-094.cjs', 'bump-093.cjs']) {
  try {
    fs.unlinkSync('scripts/' + name);
  } catch (error) {
    /* ignore */
  }
}
console.log('version', pkg.version);
