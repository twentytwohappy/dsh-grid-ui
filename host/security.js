import { hashPassword, newSalt, verifyPassword } from './pw.js';

/**
 * 安全审批（v0.8.0）
 *
 * 插件里的页面能直接改 DSH 的模型 / 思考强度 / 权限。默认（off）和以前一样放行；
 * 但用户可以把它调成「开启安全审批」或「自动检测」，让这类改动必须经过人确认：
 *
 *   off   关 —— 和以前完全一样，直接执行
 *   auto  自动检测 —— 动作发生前 1 秒内用户点过鼠标就放行，否则等确认
 *   on    开 —— 一律等用户在画布上点「允许」
 *
 * 设计要点：
 *  - 判定完全在 Host 侧做，页面（iframe 里的不可信 HTML）说「我点了」不算数，
 *    但 Host 也没有浏览器事件；所以由 overlay（我们自己的注入脚本）记录最近一次
 *    真实 pointerdown 的时间戳，随动作一起报上来。页面自己伪造 gestureAt 时，
 *    仍然要过 overlay —— overlay 只会用它自己记录的（或 iframe 转发来的）时间。
 *  - 待确认的请求只存在于 Host 内存，带 TTL；批准时才真正执行，执行前再从 map 里
 *    取走（一次性），避免重放。
 */

/** 三档模式 */
export const SECURITY_MODES = ['off', 'auto', 'on'];

/**
 * 配置表单里给用户看的档位名。DSH 的插件配置用的是下拉/枚举，
 * 直接写中文比写 off/auto/on 直观得多，所以配置里存中文，内部再映射成 key。
 */
export const SECURITY_MODE_LABELS = {
  off: '关闭',
  auto: '自动检测',
  on: '开启'
};

/** 需要审批的动作 */
export const GUARDED_ACTIONS = ['set_model', 'set_thinking_level', 'set_permission'];

/** 自动检测档的有效窗口：动作前 1 秒内的点击算数 */
export const GESTURE_WINDOW_MS = 1000;

/** v0.9.2：「忘记密码」需要用信任鼠标点几下才允许清除密码 */
export const RECOVERY_CLICKS = 10;

/** 容差：浏览器时钟比 Host 略快时不要误判成「未来」 */
export const GESTURE_SKEW_MS = 2000;

/** 待确认请求的存活时间 */
export const APPROVAL_TTL_MS = 120000;

/** 同时挂起的请求上限，防止页面刷一堆弹窗 */
export const MAX_PENDING = 8;

/** 把任意输入归一成三档之一，未知值一律按 off（保底不拦人）。 */
export function normalizeMode(value) {
  if (SECURITY_MODES.includes(value)) return value;
  if (typeof value !== 'string') return 'off';
  const text = value.trim();
  for (const mode of SECURITY_MODES) {
    if (SECURITY_MODE_LABELS[mode] === text) return mode;
  }
  const lower = text.toLowerCase();
  return SECURITY_MODES.includes(lower) ? lower : 'off';
}

/**
 * gestureAt 是否落在「动作前 1 秒内」。
 * @param {unknown} gestureAt 毫秒时间戳
 * @param {number} [now]
 */
export function gestureWithin(gestureAt, now = Date.now(), windowMs = GESTURE_WINDOW_MS) {
  if (typeof gestureAt !== 'number' || !Number.isFinite(gestureAt) || gestureAt <= 0) return false;
  const age = now - gestureAt;
  return age >= -GESTURE_SKEW_MS && age <= windowMs;
}

/** 给用户看的一句话摘要。 */
export function describeAction(action, payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  switch (action) {
    case 'set_permission':
      return `切换权限预设为「${String(body.preset ?? '')}」`;
    case 'set_thinking_level':
      return `把思考强度调到「${String(body.level ?? '')}」`;
    case 'set_model':
      return `切换模型到「${String(body.provider ?? '')} / ${String(body.model ?? '')}」`;
    case 'set_security_mode': {
      const target = normalizeMode(body.mode);
      if (target === 'off') return '把安全审批降级到「关闭」（之后页面改模型/强度/权限不再询问）';
      return `把安全审批档位切到「${SECURITY_MODE_LABELS[target]}」`;
    }
    default:
      return `执行 ${String(action)}`;
  }
}

let approvalSeq = 0;

function nextApprovalId() {
  approvalSeq += 1;
  const random = Math.random().toString(36).slice(2, 8);
  return `ap_${Date.now().toString(36)}_${approvalSeq.toString(36)}${random}`;
}

/** 待确认的审批请求：谁在什么时候请求改什么。 */
export class SecurityGuard {
  #mode;
  #pending = new Map();
  #now;
  // v0.9.2 审批密码：只存加盐散列，明文不落内存以外的任何地方
  #passwordSalt = '';
  #passwordHash = '';
  // 「忘记密码」的恢复计数：只认被信任鼠标的真实点击
  #recoveryClicks = 0;

  /**
   * @param {string} mode off | auto | on
   * @param {{ now?: () => number }} [options]
   */
  constructor(mode = 'off', options = {}) {
    this.#mode = normalizeMode(mode);
    this.#now = typeof options.now === 'function' ? options.now : () => Date.now();
  }

  get mode() {
    return this.#mode;
  }

  /** 是否设了审批密码 */
  get passwordSet() {
    return this.#passwordHash !== '';
  }

  /** 「忘记密码」恢复进度 */
  get recoveryClicks() {
    return this.#recoveryClicks;
  }

  /**
   * 设置 / 替换密码。传空字符串等于清除。
   * @param {string} password
   * @param {string} [salt] 复用时传旧盐，否则自动生成
   */
  setPassword(password, salt) {
    if (typeof password !== 'string' || password === '') {
      this.clearPassword();
      return false;
    }
    this.#passwordSalt = typeof salt === 'string' && salt !== '' ? salt : newSalt();
    this.#passwordHash = hashPassword(password, this.#passwordSalt);
    this.#recoveryClicks = 0;
    return true;
  }

  /** 直接从磁盘恢复散列（不重新计算） */
  restorePassword(salt, hash) {
    this.#passwordSalt = typeof salt === 'string' ? salt : '';
    this.#passwordHash = typeof hash === 'string' ? hash : '';
    this.#recoveryClicks = 0;
  }

  clearPassword() {
    this.#passwordSalt = '';
    this.#passwordHash = '';
    this.#recoveryClicks = 0;
  }

  get passwordRecord() {
    return { salt: this.#passwordSalt, hash: this.#passwordHash };
  }

  /** 密码是否正确；没设密码时恒为 true */
  checkPassword(password) {
    if (!this.passwordSet) return true;
    return verifyPassword(password, this.#passwordSalt, this.#passwordHash);
  }

  /** 把 take() 拿走的条目放回去（密码校验失败时用） */
  restore(entry) {
    if (!entry || !entry.id) return false;
    this.#pending.set(entry.id, entry);
    return true;
  }

  /**
   * 记一次「忘记密码」的点击。调用方必须已经确认这是信任鼠标的真实硬件点击，
   * 满 RECOVERY_CLICKS 次就自动清除密码。
   * @returns {{ clicks: number, need: number, cleared: boolean }}
   */
  noteRecoveryClick() {
    this.#recoveryClicks += 1;
    if (this.#recoveryClicks >= RECOVERY_CLICKS) {
      this.clearPassword();
      return { clicks: RECOVERY_CLICKS, need: RECOVERY_CLICKS, cleared: true };
    }
    return { clicks: this.#recoveryClicks, need: RECOVERY_CLICKS, cleared: false };
  }

  setMode(mode) {
    this.#mode = normalizeMode(mode);
    // 关掉审批时把挂起的请求清掉：不会有人再来点它们了
    if (this.#mode === 'off') this.#pending.clear();
    return this.#mode;
  }

  /** 清掉过期请求。 */
  prune(now = this.#now()) {
    for (const [id, entry] of this.#pending) {
      if (now - entry.at > APPROVAL_TTL_MS) this.#pending.delete(id);
    }
  }

  /**
   * 无条件挂起一条请求（v0.9.3）：给「把安全审批降级到关闭」这类
   * 不能靠鼠标手势快进的危险操作使用 —— 不管哪个档位，都要人来点「允许」。
   * @param {string} action
   * @param {{ payload?: object, sessionId?: string, label?: string }} [request]
   * @returns {{ verdict: 'pending', approval: object }}
   */
  request(action, request = {}) {
    const now = this.#now();
    this.prune(now);
    const payload = request.payload && typeof request.payload === 'object' ? request.payload : {};
    const signature = `${action}|${JSON.stringify(payload)}`;
    for (const entry of this.#pending.values()) {
      if (entry.signature === signature) return { verdict: 'pending', approval: this.#view(entry) };
    }
    if (this.#pending.size >= MAX_PENDING) {
      const oldest = [...this.#pending.values()].sort((a, b) => a.at - b.at)[0];
      if (oldest) this.#pending.delete(oldest.id);
    }
    const entry = {
      id: nextApprovalId(),
      action,
      payload,
      signature,
      label: typeof request.label === 'string' && request.label !== '' ? request.label : describeAction(action, payload),
      sessionId: typeof request.sessionId === 'string' ? request.sessionId : undefined,
      at: now
    };
    this.#pending.set(entry.id, entry);
    return { verdict: 'pending', approval: this.#view(entry) };
  }

  /**
   * 判定一条动作能不能直接执行。
   * @param {string} action
   * @param {{ gestureAt?: number, sessionId?: string, payload?: object,
   *           hardwareTrust?: 'granted' | 'denied' }} request
   *   hardwareTrust 来自 Host 侧鼠标助手（v0.9.0）：
   *   'granted' = 1 秒内有被信任的鼠标真实点过；'denied' = 配置了信任设备但没有；
   *   不传 = 没配信任设备或助手不可用，退回浏览器侧 gestureAt 判定。
   * @returns {{ verdict: 'allow' } | { verdict: 'pending', approval: object }}
   */
  decide(action, request = {}) {
    const now = this.#now();
    if (this.#mode === 'off') return { verdict: 'allow' };
    if (this.#mode === 'auto') {
      if (request.hardwareTrust === 'granted') return { verdict: 'allow' };
      // 只在「没有硬件证据可用」时才信浏览器侧的 gestureAt
      if (request.hardwareTrust !== 'denied' && gestureWithin(request.gestureAt, now)) {
        return { verdict: 'allow' };
      }
    }
    this.prune(now);
    // 同一条动作重复请求时复用未过期的条目，避免页面轮询把弹窗刷成一片
    const payload = request.payload && typeof request.payload === 'object' ? request.payload : {};
    const signature = `${action}|${JSON.stringify(payload)}`;
    for (const entry of this.#pending.values()) {
      if (entry.signature === signature) return { verdict: 'pending', approval: this.#view(entry) };
    }
    if (this.#pending.size >= MAX_PENDING) {
      // 满了就先丢最旧的，保证最新的意图能被确认
      const oldest = [...this.#pending.values()].sort((a, b) => a.at - b.at)[0];
      if (oldest) this.#pending.delete(oldest.id);
    }
    const entry = {
      id: nextApprovalId(),
      action,
      payload,
      signature,
      label: describeAction(action, payload),
      sessionId: typeof request.sessionId === 'string' ? request.sessionId : undefined,
      at: now
    };
    this.#pending.set(entry.id, entry);
    return { verdict: 'pending', approval: this.#view(entry) };
  }

  /** 给浏览器看的挂起列表（不含 sessionId）。 */
  list() {
    this.prune();
    return [...this.#pending.values()]
      .sort((a, b) => a.at - b.at)
      .map(entry => this.#view(entry));
  }

  /** 取走一条（一次性）：返回内部条目或 null。 */
  take(id) {
    this.prune();
    const entry = this.#pending.get(id);
    if (!entry) return null;
    this.#pending.delete(id);
    return entry;
  }

  /** 用户点了「拒绝」：直接丢弃。 */
  drop(id) {
    return this.#pending.delete(id);
  }

  clear() {
    this.#pending.clear();
  }

  #view(entry) {
    return { id: entry.id, action: entry.action, label: entry.label, at: entry.at };
  }
}
