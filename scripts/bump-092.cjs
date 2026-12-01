const fs = require('node:fs');

// 1) 版本号
const pkgPath = 'package.json';
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
pkg.version = '0.9.2';
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

const bridgePath = 'client/bridge.js';
let bridge = fs.readFileSync(bridgePath, 'utf8');
bridge = bridge.replace(/version: '0\.9\.1'/, "version: '0.9.2'");
fs.writeFileSync(bridgePath, bridge, 'utf8');

// 2) README：当前版本 + 变更记录
const readmePath = 'README.md';
let readme = fs.readFileSync(readmePath, 'utf8').replace(/\r\n/g, '\n');
readme = readme.replace(/当前版本[：:]\s*\**0\.9\.1\**/g, '当前版本：0.9.2');
readme = readme.replace(/v0\.9\.1/g, (m, offset, src) => (src.startsWith('### v0.9.2') ? m : m));

const entry = `### v0.9.2

- **审批密码（可选）**：在悬浮球 ⚙ 的「审批密码」里设一个任意字符串。设了之后，
  点「允许」必须在弹窗里同时输入密码，否则 Host 直接拒绝（\`grid-ui/bad-password\`），
  并且那条审批不会丢、可以重试。
- **改密码要原密码**，**关闭密码也要原密码**。
- **忘记密码**：拿「信任的鼠标」在 ⚙ 里连点 10 次即可清除密码 —— 每次点击都要过 Host
  侧硬件校验（Raw Input 设备匹配 + 非注入），所以 AI 用 computer use 点十下也不算。
- 密码只存加盐 SHA-256（\`host/pw.js\`），明文不落盘、也不进 \`/state\`。
- 新增动作：\`set_password\` / \`clear_password\` / \`recovery_click\`；
  \`state.security\` 增加 \`passwordSet\` / \`recoveryClicks\` / \`recoveryNeed\`。
- 测试新增第 [11] 节「审批密码」17 项。

`;

if (!readme.includes('### v0.9.2')) {
  readme = readme.replace('### v0.9.1', entry + '### v0.9.1');
}
fs.writeFileSync(readmePath, readme, 'utf8');

// 3) 清理临时补丁脚本
for (const name of ['patch-import.cjs', 'append-css.cjs', 'patch-test-092.cjs', 'patch-test-hid.cjs', 'patch-test-hid2.cjs', 'patch-test-hid3.cjs']) {
  try {
    fs.unlinkSync('scripts/' + name);
    console.log('removed scripts/' + name);
  } catch (error) {
    /* ignore */
  }
}
console.log('version', pkg.version);
