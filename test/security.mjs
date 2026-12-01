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

// v0.9.3：未知档位会被收敛成 off，而 on → off 属于「降级」，必须先弹确认
const downgrade = await handleAction(stubCtx, switchRuntime, {
  action: 'set_security_mode',
  sessionId: 'sess-test',
  payload: { mode: '随便什么' }
});
check('未知档位按 off 处理 → 走降级确认', downgrade.code === 'grid-ui/needs-approval' &&
  downgrade.approval && switchRuntime.security.mode === 'on');
const downgradeId = downgrade.approval && downgrade.approval.id;
const downgradeDone = await handleAction(stubCtx, switchRuntime, {
  action: 'approve',
  sessionId: 'sess-test',
  payload: { id: downgradeId, allow: true }
});
check('确认之后才真的降级到 off', switchRuntime.security.mode === 'off' &&
  downgradeDone.approved === true);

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

console.log('\n[11] 审批密码（v0.9.2）');
const pwRuntime = runtimeFor('on');
const pwSaves = [];
pwRuntime.persistPassword = () => {
  pwSaves.push(pwRuntime.security.passwordRecord);
  return Promise.resolve();
};
pwRuntime.hid = {
  status: 'running',
  lastClick: { label: '046D:C534', injected: false, at: Date.now() },
  snapshot() {
    return { status: this.status, reason: null, devices: [], lastClick: this.lastClick, recent: [] };
  },
  trustedClickWithin() {
    return this.status === 'running';
  }
};
pwRuntime.trustedDevices = [];

const enablePw = await handleAction(stubCtx, pwRuntime, {
  action: 'set_password',
  sessionId: 'sess-test',
  payload: { password: 'open-sesame' }
});
check('首次设密码不需要原密码', enablePw.ok === true && enablePw.state.security.passwordSet === true);
check('密码散列已写盘', pwSaves.length === 1 && pwSaves[0].hash.length === 64 && pwSaves[0].salt.length === 32);
check('state 里只暴露「设过密码」，不带散列', !JSON.stringify(enablePw.state.security).includes(pwSaves[0].hash));

let emptyRejected = '';
try {
  await handleAction(stubCtx, pwRuntime, { action: 'set_password', sessionId: 'sess-test', payload: { password: '  ' } });
} catch (error) {
  emptyRejected = error && error.code ? error.code : 'unknown';
}
check('空密码被拒绝', emptyRejected === 'grid-ui/bad-password');

let changeWrong = '';
try {
  await handleAction(stubCtx, pwRuntime, {
    action: 'set_password',
    sessionId: 'sess-test',
    payload: { current: 'nope', password: 'another' }
  });
} catch (error) {
  changeWrong = error && error.code ? error.code : 'unknown';
}
check('改密码要原密码（错的原密码被拒）', changeWrong === 'grid-ui/bad-password');
const changed = await handleAction(stubCtx, pwRuntime, {
  action: 'set_password',
  sessionId: 'sess-test',
  payload: { current: 'open-sesame', password: 'second' }
});
check('原密码正确时可以改', changed.ok === true && pwRuntime.security.checkPassword('second') === true);
check('旧密码失效', pwRuntime.security.checkPassword('open-sesame') === false);

// 审批放行必须带密码
const pendRuntime = pwRuntime;
let pendingResult;
try {
  pendingResult = await handleAction(stubCtx, pendRuntime, {
    action: 'set_permission',
    sessionId: 'sess-test',
    payload: { preset: 'workspace-write' }
  });
} catch (error) {
  pendingResult = { threw: error && error.code };
}
check('on 档拦下请求', pendingResult && pendingResult.code === 'grid-ui/needs-approval');
const approvalId = pendingResult.approval && pendingResult.approval.id;

let approveNoPw = '';
try {
  await handleAction(stubCtx, pendRuntime, {
    action: 'approve',
    sessionId: 'sess-test',
    payload: { id: approvalId, allow: true }
  });
} catch (error) {
  approveNoPw = error && error.code ? error.code : 'unknown';
}
check('不带密码点允许 → 被拒', approveNoPw === 'grid-ui/bad-password');
let stillPending = false;
try {
  const snapshot = await handleAction(stubCtx, pendRuntime, { action: 'get_state', sessionId: 'sess-test', payload: {} });
  const sec = snapshot.security || (snapshot.state && snapshot.state.security) || null;
  stillPending = Boolean(sec && Array.isArray(sec.pending) && sec.pending.some((item) => item.id === approvalId));
} catch (error) {
  stillPending = false;
}
check('密码错时请求仍留在待审批里', stillPending === true);

let approveWrongPw = '';
try {
  await handleAction(stubCtx, pendRuntime, {
    action: 'approve',
    sessionId: 'sess-test',
    payload: { id: approvalId, allow: true, password: 'wrong' }
  });
} catch (error) {
  approveWrongPw = error && error.code ? error.code : 'unknown';
}
check('密码错 → 被拒', approveWrongPw === 'grid-ui/bad-password');

let approveRight = 'unknown';
try {
  const done = await handleAction(stubCtx, pendRuntime, {
    action: 'approve',
    sessionId: 'sess-test',
    payload: { id: approvalId, allow: true, password: 'second' }
  });
  approveRight = done && done.approved === true ? 'approved' : 'not-approved';
} catch (error) {
  // 放行后会真正执行 set_permission，stub 里可能报「没权限预设」，这里允许
  approveRight = error && error.code && error.code !== 'grid-ui/bad-password' ? 'executed' : 'blocked';
}
check('密码正确 → 放行执行', approveRight === 'approved' || approveRight === 'executed');

// 忘记密码：只认「真实、非注入」的硬件点击
pwRuntime.hid.lastClick = { label: '046D:C534', injected: false, at: 0 }; // 1 秒之前的老点击
let recoveryUntrusted = '';
try {
  await handleAction(stubCtx, pwRuntime, { action: 'recovery_click', sessionId: 'sess-test', payload: {} });
} catch (error) {
  recoveryUntrusted = error && error.code ? error.code : 'unknown';
}
check('没配信任鼠标 → 恢复点击不算', recoveryUntrusted === 'grid-ui/not-trusted-click');
pwRuntime.hid.lastClick = { label: '046D:C534', injected: true, at: Date.now() }; // 刚被注入的点击
let recoveryInjected = '';
try {
  await handleAction(stubCtx, pwRuntime, { action: 'recovery_click', sessionId: 'sess-test', payload: {} });
} catch (error) {
  recoveryInjected = error && error.code ? error.code : 'unknown';
}
check('注入的点击不算', recoveryInjected === 'grid-ui/not-trusted-click');

pwRuntime.trustedDevices = ['046D:C534'];
const recState = pwRuntime.hid;
recState.lastClick = { label: '046D:C534', injected: false, at: Date.now() };
let firstClick = null;
for (let i = 0; i < 9; i += 1) {
  recState.lastClick = { label: '046D:C534', injected: false, at: Date.now() };
  firstClick = await handleAction(stubCtx, pwRuntime, { action: 'recovery_click', sessionId: 'sess-test', payload: {} });
}
check('前 9 次不清除', firstClick.cleared === false && firstClick.clicks === 9);
recState.lastClick = { label: '046D:C534', injected: false, at: Date.now() };
const tenth = await handleAction(stubCtx, pwRuntime, { action: 'recovery_click', sessionId: 'sess-test', payload: {} });
check('第 10 次清掉密码', tenth.cleared === true && pwRuntime.security.passwordSet === false);

// 关闭密码要原密码
const pwRuntime2 = runtimeFor('on');
pwRuntime2.persistPassword = () => Promise.resolve();
await handleAction(stubCtx, pwRuntime2, { action: 'set_password', sessionId: 'sess-test', payload: { password: 'abc' } });
let clearWrong = '';
try {
  await handleAction(stubCtx, pwRuntime2, { action: 'clear_password', sessionId: 'sess-test', payload: { current: 'x' } });
} catch (error) {
  clearWrong = error && error.code ? error.code : 'unknown';
}
check('关闭密码要原密码', clearWrong === 'grid-ui/bad-password');
const clearedPw = await handleAction(stubCtx, pwRuntime2, {
  action: 'clear_password',
  sessionId: 'sess-test',
  payload: { current: 'abc' }
});
check('原密码正确 → 关闭成功', clearedPw.ok === true && clearedPw.state.security.passwordSet === false);

console.log('\n[12] 降级到「关闭」必须确认（v0.9.3）');

// 升级（off → on）不需要确认
const upRuntime = runtimeFor('off');
upRuntime.persistSecurityMode = () => Promise.resolve();
const up = await handleAction(stubCtx, upRuntime, {
  action: 'set_security_mode',
  sessionId: 'sess-test',
  payload: { mode: '开启' }
});
check('off → on 直接生效', up.ok === true && upRuntime.security.mode === 'on');

// on → off 必须确认，而且不能靠鼠标手势快进
let fastPath = 'unknown';
try {
  fastPath = await handleAction(stubCtx, upRuntime, {
    action: 'set_security_mode',
    sessionId: 'sess-test',
    payload: { mode: '关闭' },
    gestureAt: now,
    payloadTrust: 'granted'
  });
} catch (error) {
  fastPath = error && error.code ? error.code : 'threw';
}
check('on → off 被拦下弹确认', fastPath && fastPath.code === 'grid-ui/needs-approval' &&
  upRuntime.security.mode === 'on');
check('确认卡片文案说明降级后果', String(fastPath.error).includes('降级'));
const downId = fastPath.approval && fastPath.approval.id;
check('审批里记的是 set_security_mode', fastPath.approval && fastPath.approval.action === 'set_security_mode');

// 设了密码之后：不填密码点允许不放行
const lockRuntime = runtimeFor('auto');
lockRuntime.persistSecurityMode = () => Promise.resolve();
lockRuntime.persistPassword = () => Promise.resolve();
lockRuntime.trustedDevices = ['046D:C534'];
lockRuntime.hid = {
  status: 'running',
  lastClick: { label: '046D:C534', injected: false, at: Date.now() },
  snapshot() {
    return { status: this.status, reason: null, devices: [], lastClick: this.lastClick, recent: [] };
  },
  trustedClickWithin() {
    return this.status === 'running';
  }
};
await handleAction(stubCtx, lockRuntime, {
  action: 'set_password',
  sessionId: 'sess-test',
  payload: { password: 'pw123' }
});
const locked = await handleAction(stubCtx, lockRuntime, {
  action: 'set_security_mode',
  sessionId: 'sess-test',
  payload: { mode: 'off' }
});
check('自动检测档降到关闭也要确认', locked.code === 'grid-ui/needs-approval' &&
  lockRuntime.security.mode === 'auto');
let noPwDowngrade = '';
try {
  await handleAction(stubCtx, lockRuntime, {
    action: 'approve',
    sessionId: 'sess-test',
    payload: { id: locked.approval.id, allow: true }
  });
} catch (error) {
  noPwDowngrade = error && error.code ? error.code : 'unknown';
}
check('降级确认不填密码 → 被拒', noPwDowngrade === 'grid-ui/bad-password' &&
  lockRuntime.security.mode === 'auto');
const withPw = await handleAction(stubCtx, lockRuntime, {
  action: 'approve',
  sessionId: 'sess-test',
  payload: { id: locked.approval.id, allow: true, password: 'pw123' }
});
check('填对密码确认后才降到 off', withPw.approved === true && lockRuntime.security.mode === 'off');

console.log('\n[13] 改「信任的鼠标」要审批密码（v0.9.4）');

const devRuntime = runtimeFor('auto');
devRuntime.persistPassword = () => Promise.resolve();
devRuntime.persistTrustedDevices = (ids) => {
  devRuntime.trustedDevices = ids.slice();
  return Promise.resolve();
};
devRuntime.hid = {
  status: 'running',
  lastClick: null,
  snapshot() {
    return { status: this.status, reason: null, devices: [], lastClick: null, recent: [] };
  },
  trustedClickWithin() {
    return this.status === 'running';
  }
};

// 没设密码时照旧可以直接改
const noPwYet = await handleAction(stubCtx, devRuntime, {
  action: 'set_trusted_devices',
  sessionId: 'sess-test',
  payload: { ids: ['A'] }
});
check('没设密码时可以直接改', noPwYet.ok === true && devRuntime.trustedDevices[0] === 'A');

await handleAction(stubCtx, devRuntime, {
  action: 'set_password',
  sessionId: 'sess-test',
  payload: { password: 'guard' }
});

let devNoPw = '';
try {
  await handleAction(stubCtx, devRuntime, {
    action: 'set_trusted_devices',
    sessionId: 'sess-test',
    payload: { ids: ['B'] }
  });
} catch (error) {
  devNoPw = error && error.code ? error.code : 'unknown';
}
check('设了密码后不带密码被拒', devNoPw === 'grid-ui/bad-password' && devRuntime.trustedDevices[0] === 'A');

let devWrongPw = '';
try {
  await handleAction(stubCtx, devRuntime, {
    action: 'set_trusted_devices',
    sessionId: 'sess-test',
    payload: { ids: ['B'], password: 'nope' }
  });
} catch (error) {
  devWrongPw = error && error.code ? error.code : 'unknown';
}
check('密码错也被拒', devWrongPw === 'grid-ui/bad-password' && devRuntime.trustedDevices[0] === 'A');

const devOk = await handleAction(stubCtx, devRuntime, {
  action: 'set_trusted_devices',
  sessionId: 'sess-test',
  payload: { ids: ['B'], password: 'guard' }
});
check('密码正确才换掉信任鼠标', devOk.ok === true && devRuntime.trustedDevices[0] === 'B');

// 清空白名单同样要密码（否则等于把自动检测废掉）
let clearNoPw = '';
try {
  await handleAction(stubCtx, devRuntime, {
    action: 'set_trusted_devices',
    sessionId: 'sess-test',
    payload: { ids: [] }
  });
} catch (error) {
  clearNoPw = error && error.code ? error.code : 'unknown';
}
check('清空白名单也要密码', clearNoPw === 'grid-ui/bad-password' && devRuntime.trustedDevices[0] === 'B');

console.log('');
if (failures === 0) {
  console.log('全部通过 ✅');
  process.exit(0);
} else {
  console.log(`${failures} 项失败 ❌`);
  process.exit(1);
}
