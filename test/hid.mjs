/**
 * 鼠标助手（host/hid.js）的纯逻辑测试：不启动进程、不编译，只验协议解析与判定。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseLine, shortDeviceId, HidWatch } = await import('../host/hid.js');

let pass = 0;
let fail = 0;
function ok(name, condition, extra) {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

console.log('[1] 协议解析');
ok('READY 解析出 raw/hook', (() => {
  const event = parseLine('READY\traw=1\thook=1');
  return event.kind === 'ready' && event.raw === true && event.hook === true;
})());
ok('READY raw=0', parseLine('READY\traw=0\thook=1').raw === false);
ok('DEV 解析设备路径', parseLine('DEV\t\\\\?\\HID#VID_046D&PID_C534#x\t0').id === '\\\\?\\HID#VID_046D&PID_C534#x');
ok('CLICK injected=0', parseLine('CLICK\tdev\t0').injected === false);
ok('CLICK injected=1', parseLine('CLICK\tdev\t1').injected === true);
ok('BYE 认得', parseLine('BYE').kind === 'bye');
ok('空行返回 null', parseLine('   ') === null);
ok('垃圾行返回 null', parseLine('<html>404</html>') === null);

console.log('[2] 设备短标签');
ok('VID/PID', shortDeviceId('\\\\?\\HID#VID_046d&PID_c534&MI_01#7&15cc7b20&0&0000#{...}') === '046D:C534');
ok('无 VID/PID 退化到片段', shortDeviceId('\\\\?\\SOMETHING#abcdef#0') === 'abcdef');

console.log('[3] trustedClickWithin');
const watch = new HidWatch();
watch.lastClick = { id: 'A', label: 'A', injected: false, at: Date.now() };
ok('未注入 + 白名单包含 → 命中', Boolean(watch.trustedClickWithin(1000, ['A'])));
ok('白名单不包含 → 不命中', watch.trustedClickWithin(1000, ['B']) === null);
ok('白名单为空（不限制设备）→ 命中', Boolean(watch.trustedClickWithin(1000, [])));
watch.lastClick = { id: 'A', label: 'A', injected: false, at: Date.now() - 5000 };
ok('超出时间窗 → 不命中', watch.trustedClickWithin(1000, ['A']) === null);
watch.lastClick = { id: 'A', label: 'A', injected: false, at: Date.now() };
watch.lastClick = { id: 'A', label: 'A', injected: true, at: Date.now() };
ok('注入点击永远不算', watch.trustedClickWithin(5000, ['A']) === null);
watch.lastClick = null;
ok('没有点击记录 → 不命中', watch.trustedClickWithin(5000, ['A']) === null);

console.log('[4] snapshot 形状');
const snapshot = new HidWatch().snapshot();
ok('有 status/reason/devices/recent', typeof snapshot.status === 'string' && Array.isArray(snapshot.devices) && Array.isArray(snapshot.recent));
ok('默认 idle', snapshot.status === 'idle');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
void require;
process.exit(fail === 0 ? 0 : 1);
