/**
 * dsh-grid-ui · test/security.mjs
 * 安全审批的单元 + 接线测试（v0.8.0）。
 *
 * 覆盖：
 *   1. normalizeMode 把未知值收敛到 off
 *   2. gestureWithin：窗口内 / 窗口外 / 时钟略快 / 空值
 *   3. SecurityGuard：off 放行、on 一律挂起、auto 按点击新鲜度分流
 *   4. 同一条动作重复请求复用同一条审批（不刷屏）
 *   5. take 是一次性的、drop 丢弃、TTL 过期自动清理、上限淘汰最旧
 *   6. handleAction 在 on 档拦下 set_permission，在 off 档放行到真实执行（这里会因为
 *      假环境没有 permissionPresets 而报错，正好证明它没被闸门挡住）
 *   7. approve 拒绝路径能正常回状态
 *
 * 运行：node test/security.mjs
 */

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
let failures = 0;

function check(name, passed, detail) {
  if (passed) {
    console.log(`  ok  ${name}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`);
}

const securityModule = await import(pathToFileURL(join(ROOT, 'host', 'security.js')).href);
const { SecurityGuard, normalizeMode, gestureWithin, describeAction, APPROVAL_TTL_MS, MAX_PENDING, GESTURE_WINDOW_MS } =
  securityModule;

console.log('\n[1] normalizeMode');
check('off 保持 off', normalizeMode('off') === 'off');
check('auto 保持 auto', normalizeMode('auto') === 'auto');
check('未知值收敛为 off', normalizeMode('whatever') === 'off' && normalizeMode(undefined) === 'off');
check('中文档位名认得', normalizeMode('关闭') === 'off' && normalizeMode('自动检测') === 'auto' && normalizeMode('开启') === 'on');
check('大小写与空白容错', normalizeMode(' ON ') === 'on' && normalizeMode('Auto') === 'auto');

console.log('\n[2] gestureWithin');
const now = 1_000_000;
check('刚点过（100ms 前）算数', gestureWithin(now - 100, now) === true);
check('超过 1 秒不算数', gestureWithin(now - GESTURE_WINDOW_MS - 1, now) === false);
check('浏览器时钟慢 500ms 也算数', gestureWithin(now + 500, now) === true);
check('离谱的未来时间不算数', gestureWithin(now + 100000, now) === false);
check('0 / null / 字符串都不算数', [0, null, undefined, '123'].every(value => gestureWithin(value, now) === false));

console.log('\n[3] SecurityGuard 三档分流');
const off = new SecurityGuard('off', { now: () => now });
check('off：直接放行', off.decide('set_permission', { gestureAt: 0 }).verdict === 'allow');

const on = new SecurityGuard('on', { now: () => now });
const onDecision = on.decide('set_permission', { payload: { preset: '完全访问' }, gestureAt: now });
check('on：挂起等待确认', onDecision.verdict === 'pending');
check('on：即便刚点过也要确认', on.decide('set_model', { payload: { provider: 'p', model: 'm' }, gestureAt: now }).verdict === 'pending');
check('挂起项带可读摘要', /完全访问/.test(onDecision.approval.label));

const auto = new SecurityGuard('auto', { now: () => now });
check('auto：刚点过就放行', auto.decide('set_thinking_level', { payload: { level: 'high' }, gestureAt: now - 200 }).verdict === 'allow');
check('auto：没点过要确认', auto.decide('set_thinking_level', { payload: { level: 'high' }, gestureAt: now - 5000 }).verdict === 'pending');

// v0.9.0：信任鼠标的硬件证据优先于浏览器手势
const hw = new SecurityGuard('auto', { now: () => now });
check(
  'auto：信任鼠标刚点过 → 放行',
  hw.decide('set_permission', { payload: { preset: 'a' }, gestureAt: 0, hardwareTrust: 'granted' }).verdict === 'allow'
);
check(
  'auto：浏览器说点过、但硬件没点 → 仍要确认',
  hw.decide('set_permission', { payload: { preset: 'b' }, gestureAt: now, hardwareTrust: 'denied' }).verdict === 'pending'
);
check(
  'auto：没配信任设备 → 退回浏览器手势',
  hw.decide('set_permission', { payload: { preset: 'c' }, gestureAt: now, hardwareTrust: undefined }).verdict === 'allow'
);
const hwOn = new SecurityGuard('on', { now: () => now });
check(
  'on：硬件点过也要确认',
  hwOn.decide('set_model', { payload: { provider: 'p', model: 'm' }, hardwareTrust: 'granted' }).verdict === 'pending'
);
check(
  'off：硬件拒绝也放行',
  new SecurityGuard('off', { now: () => now }).decide('set_model', { payload: {}, hardwareTrust: 'denied' }).verdict === 'allow'
);

console.log('\n[4] 重复请求复用同一条审批');
const repeat = new SecurityGuard('on', { now: () => now });
const first = repeat.decide('set_model', { payload: { provider: 'a', model: 'b' } });
const again = repeat.decide('set_model', { payload: { provider: 'a', model: 'b' } });
check('同 payload 复用 id', first.approval.id === again.approval.id);
check('列表里只有一条', repeat.list().length === 1);

console.log('\n[5] take / drop / TTL / 上限');
const taken = repeat.take(first.approval.id);
check('take 拿得到条目', Boolean(taken) && taken.action === 'set_model');
check('take 之后列表为空', repeat.list().length === 0);
check('take 是一次性的', repeat.take(first.approval.id) === null);

const dropGuard = new SecurityGuard('on', { now: () => now });
const dropItem = dropGuard.decide('set_permission', { payload: { preset: 'x' } });
check('drop 成功', dropGuard.drop(dropItem.approval.id) === true);
check('drop 之后列表为空', dropGuard.list().length === 0);

let clock = now;
const ttlGuard = new SecurityGuard('on', { now: () => clock });
ttlGuard.decide('set_permission', { payload: { preset: 'y' } });
clock += APPROVAL_TTL_MS + 1;
check('过期条目自动清理', ttlGuard.list().length === 0);

const capped = new SecurityGuard('on', { now: () => now });
for (let i = 0; i < MAX_PENDING + 3; i += 1) {
  capped.decide('set_model', { payload: { provider: 'p', model: `m${i}` } });
}
check(`挂起上限 ${MAX_PENDING}`, capped.list().length === MAX_PENDING);
check('淘汰的是最旧的', !capped.list().some(item => /m0$/.test(item.label)));

check('describeAction 三个动作都有中文', [
  describeAction('set_model', { provider: 'p', model: 'm' }),
  describeAction('set_thinking_level', { level: 'high' }),
  describeAction('set_permission', { preset: 'p' })
].every(text => typeof text === 'string' && text.length > 4));

console.log('\n[6] handleAction 闸门');
const { handleAction } = await import(pathToFileURL(join(ROOT, 'host', 'actions.js')).href);

const stubCtx = { get: () => undefined };
const runtimeFor = mode => ({
  registry: { list: () => [], listPages: () => [], pageCount: 0 },
  cache: { lastSessionId: 'sess-test' },
  catalog: { effortsOf: async () => [] },
  security: new SecurityGuard(mode, { now: () => now })
});

const gated = await handleAction(stubCtx, runtimeFor('on'), {
  action: 'set_permission',
  sessionId: 'sess-test',
  payload: { preset: 'workspace-write' },
  gestureAt: now
});
check('on 档：被拦下', gated.ok === false && gated.code === 'grid-ui/needs-approval');
check('on 档：带回审批 id', Boolean(gated.approval && gated.approval.id));
check('on 档：state 里带 security.mode', gated.state && gated.state.security && gated.state.security.mode === 'on');

let openError = null;
try {
  await handleAction(stubCtx, runtimeFor('off'), {
    action: 'set_permission',
    sessionId: 'sess-test',
    payload: { preset: 'workspace-write' },
    gestureAt: 0
  });
} catch (error) {
  openError = error;
}
check(
  'off 档：闸门放行到真实执行（这里因假环境缺 permissionPresets 而失败）',
  Boolean(openError) && openError.code === 'grid-ui/no-permissions',
  openError && openError.code
);

const autoRuntime = runtimeFor('auto');
const autoAllowed = await (async () => {
  try {
    await handleAction(stubCtx, autoRuntime, {
      action: 'set_thinking_level',
      sessionId: 'sess-test',
      payload: { level: 'high' },
      gestureAt: Date.now()
    });
    return 'passed-gate';
  } catch (error) {
    return error.code === 'grid-ui/needs-approval' ? 'blocked' : 'passed-gate';
  }
})();
check('auto 档：刚点过（真实时钟）不拦', autoAllowed === 'passed-gate');

console.log('\n[7] approve 拒绝路径');
const rejectGuard = new SecurityGuard('on', { now: () => Date.now() });
const rejectRuntime = runtimeFor('on');
rejectRuntime.security = rejectGuard;
const pending = await handleAction(stubCtx, rejectRuntime, {
  action: 'set_permission',
  sessionId: 'sess-test',
  payload: { preset: 'workspace-write' }
});
const rejected = await handleAction(stubCtx, rejectRuntime, {
  action: 'approve',
  sessionId: 'sess-test',
  payload: { id: pending.approval.id, allow: false }
});
check('拒绝后返回 ok 且 approved=false', rejected.ok === true && rejected.approved === false);
check('拒绝后挂起列表清空', rejectRuntime.security.list().length === 0);

console.log('\n[8] set_security_mode 档位切换与落盘');
const switchRuntime = runtimeFor('off');
const savedModes = [];
switchRuntime.persistSecurityMode = (mode) => {
  savedModes.push(mode);
  return Promise.resolve();
};
const switched = await handleAction(stubCtx, switchRuntime, {
  action: 'set_security_mode',
  sessionId: 'sess-test',
  payload: { mode: '开启' }
});
check('中文档位写进 guard', switchRuntime.security.mode === 'on');
check('返回值带回档位与新 state', switched.ok === true && switched.mode === 'on' &&
  switched.state.security.mode === 'on');
check('落盘回调收到归一后的英文 key', savedModes.length === 1 && savedModes[0] === 'on');
check('state 里带三档与中文名', Array.isArray(switched.state.security.modes) &&
  switched.state.security.labels.on === '开启');

const backToOff = await handleAction(stubCtx, switchRuntime, {
  action: 'set_security_mode',
  sessionId: 'sess-test',
  payload: { mode: '随便什么' }
});
check('未知档位收敛为 off', backToOff.mode === 'off' && switchRuntime.security.mode === 'off');

console.log('\n[9] set_trusted_devices 信任鼠标白名单');
const trustRuntime = runtimeFor('auto');
const savedTrust = [];
trustRuntime.persistTrustedDevices = (ids) => {
  savedTrust.push(ids.slice());
  trustRuntime.trustedDevices = ids.slice();
  return Promise.resolve();
};
const trustedResult = await handleAction(stubCtx, trustRuntime, {
  action: 'set_trusted_devices',
  sessionId: 'sess-test',
  payload: { ids: ['\\\\?\\HID#VID_046D&PID_C534', '  ', '\\\\?\\HID#VID_413C&PID_301A'] }
});
check('过滤空白项并写盘', savedTrust.length === 1 && savedTrust[0].length === 2);
check('返回值带回白名单', trustedResult.ok === true && trustedResult.trusted.length === 2);
check('state.security.trusted 已更新', trustedResult.state.security.trusted.length === 2);

const clearedTrust = await handleAction(stubCtx, trustRuntime, {
  action: 'set_trusted_devices',
  sessionId: 'sess-test',
  payload: {}
});
check('缺省参数清空白名单', clearedTrust.trusted.length === 0 && trustRuntime.trustedDevices.length === 0);

// 没勾设备时不应影响档位判定：hardwareTrust 为 undefined，沿用浏览器手势
let gestureOutcome = 'unknown';
try {
  await handleAction(stubCtx, trustRuntime, {
    action: 'set_thinking_level',
    sessionId: 'sess-test',
    payload: { level: 'high' },
    gestureAt: now
  });
  gestureOutcome = 'passed';
} catch (error) {
  // 闸门放行后会走到真正的执行逻辑，stub 环境里会因为没有模型而报错 —— 这正好证明它没被拦
  gestureOutcome = error && error.code === 'grid-ui/unknown-model' ? 'gate-passed' : 'blocked';
}
check('无白名单 + 新鲜手势 → 闸门放行', gestureOutcome === 'gate-passed');

console.log('\n[10] start_hid 手动启动鼠标助手（v0.9.1）');
const hidRuntime = runtimeFor('auto');
const fakeHid = {
  status: 'idle',
  reason: null,
  lastClick: null,
  start() {
    this.status = 'running';
    return this.status;
  },
  snapshot() {
    return { status: this.status, reason: this.reason, devices: [], lastClick: null, recent: [] };
  }
};
hidRuntime.hid = fakeHid;
const started = await handleAction(stubCtx, hidRuntime, {
  action: 'start_hid',
  sessionId: 'sess-test',
  payload: {}
});
check('start_hid 把助手拉起来', fakeHid.status === 'running');
check('返回值带回助手状态', started.ok === true && started.hid && started.hid.status === 'running');
check('state.security.hid 同步', started.state.security.hid.status === 'running');

console.log('');
if (failures === 0) {
  console.log('全部通过 ✅');
  process.exit(0);
} else {
  console.log(`${failures} 项失败 ❌`);
  process.exit(1);
}
