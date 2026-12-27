/* ============================================================================
 * dsh-grid-ui · client/overlay.js
 * ----------------------------------------------------------------------------
 * 这是**注入到 DSH Web 页面**的浏览器端脚本（由 Host 半通过
 * `ctx.webServer.tapIndex(html => ...)` 注入 <script defer src>）。
 *
 * 结构（对应需求 3.2 / 3.3 / 3.6 + v0.4 的画布分页与全屏面板）：
 *   .dshgu-root               全屏、pointer-events:none 的最外层容器
 *   ├─ .dshgu-grid            200x200 逻辑网格锚点（不画线）
 *   ├─ .dshgu-windows         窗口层：当前页的窗口 / 按钮（fixed + 百分比定位）
 *   ├─ .dshgu-panel           全屏面板层：按需创建，铺满整个 DSH 窗口
 *   └─ .dshgu-ball            悬浮球：切换模式；自定义模式下纵向拉长，带翻页 / 新建 / 删除
 *
 * 数据来源：轮询 Host 的 GET /dsh-grid-ui/state，按 revision 增量更新窗口与页。
 * 与 iframe 的通信：window.postMessage（见 client/bridge.js）。
 * ========================================================================== */
(function () {
  'use strict';

  /**
   * 本实例的 API 根路径。Host 把路由固定在 `/dsh-grid-ui/*`（见 host/web.js 顶部
   * 注释：路径带实例 ID 会让已注入的 index.html 指向不存在的地址）。
   * 这里仍然从自己的 <script src> 反推前缀，便于将来换前缀时不改客户端。
   */
  var BASE = (function () {
    try {
      var script = document.currentScript;
      if (script && script.src) {
        var path = new URL(script.src, window.location.href).pathname;
        var at = path.lastIndexOf('/overlay.js');
        if (at > 0) return path.slice(0, at);
      }
    } catch (error) {
      /* 回退到默认前缀 */
    }
    return '/dsh-grid-ui';
  })();

  // 同一路径重复注入：说明本实例已经跑起来了，直接跳过
  var previous = window.__DSH_GRID_UI__;
  if (previous && previous.base === BASE) return;

  // 不同路径（插件刚热重载）：先拆掉旧实例的 DOM / 定时器 / 监听器，再接管
  if (previous && typeof previous.teardown === 'function') {
    try {
      previous.teardown();
    } catch (error) {
      /* 旧实例已损坏也不该拦住新实例 */
    }
  }

  var POLL_INTERVAL_MS = 700;
  var READY_TIMEOUT_MS = 8000;
  /** 翻页时最多保留多少个「隐藏窗口」（保住 iframe 里的音频/定时器/状态） */
  var MAX_HIDDEN_WINDOWS = 40;
  var STORAGE_KEY = 'dsh-grid-ui.custom-mode';
  /** 当前画布页（0 基），按浏览器本地记忆 */
  var PAGE_KEY = 'dsh-grid-ui.page';
  /** 悬浮球位置（像素，相对视口左上角） */
  var BALL_POS_KEY = 'dsh-grid-ui.ball-pos';
  /** 悬浮球离视口边缘的最小间距 */
  var BALL_MARGIN = 6;
  /** 指针移动超过这个距离才算「拖动」，否则算「点击」 */
  var DRAG_THRESHOLD = 4;

  /** 上次保存的模式：true / false，从未保存过则为 null */
  var storedMode = loadMode();

  /** 运行时状态 */
  var ui = {
    custom: storedMode === true,
    /** 用户是否显式切换过模式（未显式切换时才允许“有窗口就自动进入自定义模式”） */
    explicit: storedMode !== null,
    /** 当前页（0 基） */
    page: loadPage(),
    /** 服务端页列表 [{index,name,windows}] */
    pages: [],
    /** @type {Map<string, object>} 当前页已渲染的窗口 */
    windows: new Map(),
    /** 最近一次 /state 的完整 payload（翻页时据此重建） */
    lastPayload: null,
    serverState: null,
    revision: -1,
    polling: false,
    cssText: '',
    bridgeText: '',
    broken: false,
    /** 轮询被拒（例如桌面端关闭了「普通浏览器访问」）时只提示一次 */
    pollBlocked: false,
    /** 最近一次真实鼠标按下的时间戳（安全审批「自动检测」档用） */
    lastGestureAt: 0,
    /** 模型 / 权限 / 思考强度目录（由 Host 的 catalog action 提供） */
    catalog: null,
    catalogAt: 0,
    catalogLoading: false,
    /** 最近一次 action 的结果，供页面展示错误（例如权限切换失败） */
    lastError: null,
    lastAction: null,
    /** 全屏面板：{ id, runtime } */
    panel: null,    /** 已应用过的 openPanel.at（避免重复打开/关闭） */
    panelAt: 0,
    /** 已应用过的 focusPage.at（AI 新建窗口时自动翻页） */
    focusAt: 0,
    /** dsh.setSession() 指定的目标会话（优先于 DOM 上的当前会话） */
    sessionOverride: undefined
  };

  /** 轮询定时器句柄（teardown 时要清掉） */
  var pollTimer = 0;

  /** @type {HTMLDivElement} */ var rootEl = null;
  /** @type {HTMLDivElement} */ var gridEl = null;
  /** @type {HTMLDivElement} */ var windowsEl = null;
  /** @type {HTMLDivElement} */ var panelEl = null;
  /** @type {HTMLButtonElement} */ var ballEl = null;
  /** @type {HTMLSpanElement} */ var ballCountEl = null;
  /** @type {HTMLSpanElement} */ var ballPageEl = null;

  // ==========================================================================
  // 小工具
  // ==========================================================================

  function el(tag, className) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function loadMode() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw === '1') return true;
      if (raw === '0') return false;
      return null; // 从未保存过：交给首次创建窗口时自动切换
    } catch (error) {
      return null;
    }
  }

  function saveMode(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value ? '1' : '0');
    } catch (error) {
      /* 隐私模式下写入可能失败，忽略即可 */
    }
  }

  function loadPage() {
    try {
      var raw = window.localStorage.getItem(PAGE_KEY);
      var value = raw === null ? 0 : parseInt(raw, 10);
      return Number.isFinite(value) && value >= 0 ? value : 0;
    } catch (error) {
      return 0;
    }
  }

  function savePage(index) {
    try {
      window.localStorage.setItem(PAGE_KEY, String(index));
    } catch (error) {
      /* ignore */
    }
  }

  /**
   * 用户显式切换模式时调用：落 localStorage（真正的持久化），同时给 Host 发一条
   * set_mode 让本次进程内的 runtime.config 也知道当前模式（热重载后不丢）。
   *
   * 为什么偏好不放 Host：dsh-settings 的 SettingsForms 只有 update/replace/mutate/write
   * 这组「插件条目配置表单」接口（签名 (ns, patch|ops, expectedRevision)），
   * 没有 ctx.settings.set()，也不适合存纯界面偏好。所以窗口「内容」走领域存储
   * （host/store.js），界面偏好走 localStorage，两者分工明确。
   */
  function rememberMode(value) {
    saveMode(value);
    fetch(BASE + '/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set_mode', payload: { mode: value ? 'custom' : 'native' } })
    }).catch(function () {
      /* Host 侧记不上不影响本地行为（localStorage 才是权威） */
    });
  }

  /** 从会话视图读取当前会话 id（DSH 在对话容器上暴露的数据属性）。 */
  function currentSessionId() {
    if (ui.sessionOverride) return ui.sessionOverride;
    try {
      var node = document.querySelector('[data-conversation-session]');
      return node ? node.getAttribute('data-conversation-session') : undefined;
    } catch (error) {
      return undefined;
    }
  }

  /** 轻量提示：3 秒后自动消失 */
  function toast(message) {
    var existing = document.getElementById('dshgu-toast');
    if (existing) existing.remove();
    var node = el('div', 'dshgu-toast');
    node.id = 'dshgu-toast';
    node.textContent = message;
    node.style.cssText =
      'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;' +
      'max-width:80vw;padding:8px 16px;border-radius:8px;font:13px/1.5 system-ui,sans-serif;' +
      'color:#fff;background:rgba(15,23,42,.9);box-shadow:0 8px 24px rgba(0,0,0,.3);pointer-events:none;' +
      'opacity:0;transition:opacity .18s ease';
    document.body.appendChild(node);
    // 下一帧再改 opacity，确保过渡生效
    requestAnimationFrame(function () {
      node.style.opacity = '1';
    });
    window.setTimeout(function () {
      node.style.opacity = '0';
      window.setTimeout(function () {
        node.remove();
      }, 220);
    }, 3000);
  }

  // ==========================================================================
  // 悬浮球：可拖动 + 位置记忆（点击 = 切换模式，拖动 = 移动）
  // ==========================================================================

  /** 拖动状态：移动超过 DRAG_THRESHOLD 才算拖动，否则视为一次点击 */
  var ballDrag = {
    active: false,
    moved: false,
    pointerId: null,
    offsetX: 0,
    offsetY: 0,
    startX: 0,
    startY: 0,
    suppressClick: false
  };

  function loadBallPosition() {
    try {
      var raw = window.localStorage.getItem(BALL_POS_KEY);
      if (!raw) return null;
      var pos = JSON.parse(raw);
      if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') return pos;
    } catch (error) {
      /* 存储内容损坏时忽略 */
    }
    return null;
  }

  function saveBallPosition(x, y) {
    try {
      window.localStorage.setItem(BALL_POS_KEY, JSON.stringify({ x: x, y: y }));
    } catch (error) {
      /* 隐私模式下写入可能失败，忽略 */
    }
  }

  /** 把坐标夹到视口内，并写回 inline style（改用 left/top，覆盖 CSS 里的 right） */
  function placeBall(x, y) {
    if (!ballEl) return null;
    var width = ballEl.offsetWidth || 44;
    var height = ballEl.offsetHeight || 44;
    var maxX = Math.max(BALL_MARGIN, window.innerWidth - width - BALL_MARGIN);
    var maxY = Math.max(BALL_MARGIN, window.innerHeight - height - BALL_MARGIN);
    var nextX = Math.min(Math.max(BALL_MARGIN, x), maxX);
    var nextY = Math.min(Math.max(BALL_MARGIN, y), maxY);
    ballEl.style.left = nextX + 'px';
    ballEl.style.top = nextY + 'px';
    ballEl.style.right = 'auto';
    ballEl.style.bottom = 'auto';
    return { x: nextX, y: nextY };
  }

  function restoreBallPosition() {
    var saved = loadBallPosition();
    if (saved) placeBall(saved.x, saved.y);
  }

  // ==========================================================================
  // 贴边隐藏：球拖到屏幕边缘松手就收起来，只留一条细边；鼠标碰到边缘再滑出来
  // ==========================================================================

  var EDGE_SNAP = 16;      // 松手时离边缘小于这个距离就自动收起
  var EDGE_PEEK = 6;       // 收起后露在外面多少像素
  var ballHiddenEdge = null;
  var hotzoneEl = null;

  function ensureHotzone() {
    if (hotzoneEl && hotzoneEl.parentNode) return hotzoneEl;
    hotzoneEl = el('div', 'dshgu-hotzone');
    hotzoneEl.addEventListener('pointerenter', function () {
      if (Date.now() - lastHideAt < 800) return;   // 刚收回，指针还压在边缘上，别马上又弹出来
      showBall({ keepPinned: true });
    });
    hotzoneEl.addEventListener('pointerdown', function () {
      if (Date.now() - lastHideAt < 800) return;
      showBall({ keepPinned: true });
    });
    hotzoneEl.addEventListener('pointermove', function () {
      if (ballHiddenEdge === null) return;
      if (Date.now() - lastHideAt < 800) return;
      showBall({ keepPinned: true });
    });
    (rootEl || document.body).appendChild(hotzoneEl);
    return hotzoneEl;
  }

  var ballPeekEdge = null;   // 当前是否处于收起状态（收起时是哪条边）
  var ballPinnedEdge = null; // 球被“钉”在哪条边上；展开后仍保留，走开时据此重新收起
  var ballStash = null;      // 收起前的 left/top，展开时原样还原
  var replantTimer = null;   // 展开后如果用户走开，延时重新收起
  var REPLANT_DELAY = 1400;
  var lastHideAt = 0;        // 最近一次自动收起的时间，热区展开前要过冷却

  function cancelReplant() {
    if (replantTimer) {
      clearTimeout(replantTimer);
      replantTimer = null;
    }
  }

  function scheduleReplant() {
    cancelReplant();
    if (!ballPinnedEdge) return;
    replantTimer = setTimeout(function () {
      replantTimer = null;
      if (!ballPinnedEdge) return;
      if (ballEl && ballEl.matches && ballEl.matches(':hover')) return;
      if (hotzoneEl && hotzoneEl.matches && hotzoneEl.matches(':hover')) return;
      hideBallAt(ballPinnedEdge);
    }, REPLANT_DELAY);
  }

  function hideBallAt(edge) {
    if (!ballEl) return;
    cancelReplant();
    lastHideAt = Date.now();
    // 只在“从展开态收起”时记录原位，重复收起不要覆盖，否则会记成屏幕外的坐标
    if (!ballPeekEdge) {
      ballStash = { left: ballEl.style.left, top: ballEl.style.top };
    }
    var w = ballEl.offsetWidth || 44;
    var h = ballEl.offsetHeight || 44;
    var peek = EDGE_PEEK;
    var zone = ensureHotzone();
    ballPeekEdge = edge;
    ballPinnedEdge = edge;
    ballHiddenEdge = edge;
    ballEl.classList.add('dshgu-ball-hidden');
    if (ballEl.setAttribute) ballEl.setAttribute('data-edge', edge);
    if (zone.setAttribute) zone.setAttribute('data-edge', edge);

    var left = parseFloat(ballEl.style.left);
    var top = parseFloat(ballEl.style.top);
    if (isNaN(left)) left = window.innerWidth - w - 18;
    if (isNaN(top)) top = 52;

    // 收起的位置：只留 peek 像素露在屏幕里
    var hiddenLeft = left;
    var hiddenTop = top;
    if (edge === 'left') hiddenLeft = -(w - peek);
    else if (edge === 'right') hiddenLeft = window.innerWidth - peek;
    else if (edge === 'top') hiddenTop = -(h - peek);
    else hiddenTop = window.innerHeight - peek;

    ballEl.style.transform = '';
    ballEl.style.left = hiddenLeft + 'px';
    ballEl.style.top = hiddenTop + 'px';
    ballEl.style.right = 'auto';
    ballEl.style.bottom = 'auto';

    // 热区贴着同一条边，鼠标碰到就把球拉出来
    zone.style.display = 'block';
    if (edge === 'left' || edge === 'right') {
      var zoneTop = Math.max(0, Math.min(top, window.innerHeight - h));
      zone.style.top = zoneTop + 'px';
      zone.style.height = h + 'px';
      zone.style.width = Math.max(6, peek + 2) + 'px';
      zone.style.left = edge === 'left' ? '0px' : (window.innerWidth - Math.max(6, peek + 2)) + 'px';
    } else {
      var zoneLeft = Math.max(0, Math.min(left, window.innerWidth - w));
      zone.style.left = zoneLeft + 'px';
      zone.style.width = w + 'px';
      zone.style.height = Math.max(6, peek + 2) + 'px';
      zone.style.top = edge === 'top' ? '0px' : (window.innerHeight - Math.max(6, peek + 2)) + 'px';
    }

    // 球自己也要能感知鼠标离开（热区只覆盖边缘一条）
    if (!ballEl.__dshguPeekWired) {
      ballEl.__dshguPeekWired = true;
      ballEl.addEventListener('pointerenter', cancelReplant);
      ballEl.addEventListener('pointerleave', scheduleReplant);
    }
    if (!zone.__dshguPeekWired) {
      zone.__dshguPeekWired = true;
      zone.addEventListener('pointerleave', scheduleReplant);
    }
  }

  function showBall(options) {
    cancelReplant();
    var keepPinned = Boolean(options && options.keepPinned);
    var wasPinned = Boolean(ballPeekEdge || ballPinnedEdge);
    var restore = ballStash;
    ballHiddenEdge = null;
    ballPeekEdge = null;
    ballStash = null;
    if (!keepPinned) ballPinnedEdge = null;
    if (ballEl) {
      ballEl.classList.remove('dshgu-ball-hidden');
      ballEl.style.transform = '';
      if (ballEl.removeAttribute) ballEl.removeAttribute('data-edge');
      if (keepPinned && ballPinnedEdge) {
        reanchorBall(ballPinnedEdge);
      } else if (restore && (restore.left || restore.top)) {
        if (restore.left) ballEl.style.left = restore.left;
        if (restore.top) ballEl.style.top = restore.top;
      }
    }
    if (hotzoneEl) {
      hotzoneEl.style.display = 'none';
      if (hotzoneEl.removeAttribute) hotzoneEl.removeAttribute('data-edge');
    }
    if (keepPinned) scheduleReplant();
    return wasPinned;
  }

  /** 模式切换/尺寸变化后，让球按当前尺寸重新贴到原来那条边（蓝球和绿胶囊宽高不一样） */
  function reanchorBall(edge) {
    if (!ballEl) return;
    var w = ballEl.offsetWidth || 44;
    var h = ballEl.offsetHeight || 44;
    var left = parseFloat(ballEl.style.left);
    var top = parseFloat(ballEl.style.top);
    if (!isFinite(left)) left = window.innerWidth - w - BALL_MARGIN;
    if (!isFinite(top)) top = BALL_MARGIN + 40;
    if (edge === 'left') left = 0;
    else if (edge === 'right') left = window.innerWidth - w;
    else if (edge === 'top') top = 0;
    else if (edge === 'bottom') top = window.innerHeight - h;
    left = Math.min(Math.max(0, left), Math.max(0, window.innerWidth - w));
    top = Math.min(Math.max(0, top), Math.max(0, window.innerHeight - h));
    ballEl.style.left = left + 'px';
    ballEl.style.top = top + 'px';
    ballEl.style.right = 'auto';
    ballEl.style.bottom = 'auto';
    ballEl.style.transform = '';
    ballStash = { left: left + 'px', top: top + 'px' };
  }

  function toggleBallHidden() {
    if (ballHiddenEdge) showBall();
    else {
      var rect = ballEl.getBoundingClientRect();
      var mid = rect.left + rect.width / 2;
      hideBallAt(mid < window.innerWidth / 2 ? 'left' : 'right');
    }
  }

  /** 拖动松手时判断要不要贴边收起 */
  function maybeHideBallOnEdge() {
    if (!ballEl) return;
    var rect = ballEl.getBoundingClientRect();
    var left = rect.left;
    var right = window.innerWidth - rect.right;
    var top = rect.top;
    var bottom = window.innerHeight - rect.bottom;
    var min = Math.min(left, right, top, bottom);
    if (min > EDGE_SNAP) { showBall(); return; }
    if (min === left) hideBallAt('left');
    else if (min === right) hideBallAt('right');
    else if (min === top) hideBallAt('top');
    else hideBallAt('bottom');
  }

  // ==========================================================================
  // 沉浸模式：把 DSH 窗口整个变成画布（浏览器全屏 = 隐藏任务栏）
  // ==========================================================================

  var immersiveOn = false;

  function syncImmersive() {
    immersiveOn = Boolean(document.fullscreenElement);
    document.documentElement.classList.toggle('dshgu-immersive', immersiveOn);
    if (immersiveOn) showBall();
    if (typeof broadcast === 'function') broadcast();
  }

  async function enterImmersive() {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      }
      syncImmersive();
      toast('已进入沉浸模式 · 鼠标移到屏幕边缘调出悬浮球 · Esc 退出');
    } catch (error) {
      toast('进入沉浸模式失败：' + (error && error.message ? error.message : String(error)));
    }
  }

  function exitImmersive() {
    try {
      if (document.fullscreenElement) document.exitFullscreen();
    } catch (error) {
      /* ignore */
    }
  }

  function toggleImmersive() {
    if (document.fullscreenElement) exitImmersive();
    else enterImmersive();
  }

  /** 页控件：上一次 / 下一页 / 新建 / 删除（删除需要 2 秒内点两次） */
  var deleteArmed = 0;

  function wireBallInteractions() {
    if (!ballEl) return;

    // 点击：切换模式。拖动刚结束时吞掉随之而来的这一次 click。
    // 点的是页控件（.dshgu-ball-pager）时不切换模式。
    ballEl.addEventListener('click', function (event) {
      if (event.target && event.target.closest && event.target.closest('.dshgu-ball-pager')) return;
      if (ballDrag.suppressClick) {
        ballDrag.suppressClick = false;
        return;
      }
      setCustom(!ui.custom);
    });

    ballEl.addEventListener('pointerdown', function (event) {
      // 页控件上的按下不启动拖动，否则按钮点不中
      if (event.target && event.target.closest && event.target.closest('.dshgu-ball-pager')) return;
      if (event.button !== undefined && event.button !== 0) return;
      var rect = ballEl.getBoundingClientRect();
      ballDrag.active = true;
      ballDrag.moved = false;
      ballDrag.pointerId = event.pointerId;
      ballDrag.startX = event.clientX;
      ballDrag.startY = event.clientY;
      ballDrag.offsetX = event.clientX - rect.left;
      ballDrag.offsetY = event.clientY - rect.top;
      try {
        ballEl.setPointerCapture(event.pointerId);
      } catch (error) {
        /* 不支持 pointer capture 时降级为普通拖动 */
      }
    });

    ballEl.addEventListener('pointermove', function (event) {
      if (!ballDrag.active) return;
      var dx = event.clientX - ballDrag.startX;
      var dy = event.clientY - ballDrag.startY;
      if (!ballDrag.moved && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return;
      if (!ballDrag.moved) {
        ballDrag.moved = true;
        ballEl.classList.add('dshgu-ball-dragging');
      }
      placeBall(event.clientX - ballDrag.offsetX, event.clientY - ballDrag.offsetY);
      if (event.cancelable) event.preventDefault();
    });

    function endDrag() {
      if (!ballDrag.active) return;
      ballDrag.active = false;
      ballEl.classList.remove('dshgu-ball-dragging');
      try {
        if (ballDrag.pointerId !== null) ballEl.releasePointerCapture(ballDrag.pointerId);
      } catch (error) {
        /* ignore */
      }
      if (ballDrag.moved) {
        ballDrag.suppressClick = true;
        window.setTimeout(function () {
          ballDrag.suppressClick = false;
        }, 260);
        saveBallPosition(
          parseFloat(ballEl.style.left) || BALL_MARGIN,
          parseFloat(ballEl.style.top) || BALL_MARGIN
        );
        maybeHideBallOnEdge();
      }
      ballDrag.pointerId = null;
    }

    ballEl.addEventListener('pointerup', endDrag);
    ballEl.addEventListener('pointercancel', endDrag);

    // 鼠标在任意位置移动时兜底检查：贴边且鼠标不在球上 → 安排收回
    window.addEventListener('pointermove', function (event) {
      if (!ballPinnedEdge || !ballEl || ballHiddenEdge) return;
      var target = event.target;
      if (target && ballEl.contains && ballEl.contains(target)) {
        cancelReplant();
        return;
      }
      if (!replantTimer) scheduleReplant();
    }, true);

    // 视口变化（窗口缩放/分栏）时把球拉回可见区域
    window.addEventListener('resize', function () {
      var left = parseFloat(ballEl.style.left);
      var top = parseFloat(ballEl.style.top);
      if (!isFinite(left) || !isFinite(top)) return;
      var placed = placeBall(left, top);
      if (placed) saveBallPosition(placed.x, placed.y);
      if (ballHiddenEdge) hideBallAt(ballHiddenEdge);
    });

    document.addEventListener('fullscreenchange', syncImmersive);

    // 恢复上次的位置
    restoreBallPosition();
  }

  // ==========================================================================
  // 资源加载（CSS 与 bridge 源码由 Host 从插件目录直接提供）
  // ==========================================================================

  function fetchText(url) {
    return fetch(url, { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + url);
      return response.text();
    });
  }

  /** 带退避的重试，避免 DSH 刚启动时 webServer 尚未就绪。 */
  async function loadAssets(attempt) {
    attempt = attempt || 0;
    try {
      var results = await Promise.all([
        fetchText(BASE + '/assets/grid.css'),
        fetchText(BASE + '/assets/bridge.js')
      ]);
      ui.cssText = results[0];
      // 防止 bridge 源码中出现 </script> 破坏内联注入
      ui.bridgeText = results[1].replace(/<\/script/gi, '<\\/script');
      ui.broken = false;
      return true;
    } catch (error) {
      if (attempt < 5) {
        await new Promise(function (resolve) {
          window.setTimeout(resolve, 300 * Math.pow(2, attempt));
        });
        return loadAssets(attempt + 1);
      }
      ui.broken = true;
      console.error('[dsh-grid-ui] 无法加载插件资源：', error);
      toast('dsh-grid-ui：无法加载插件资源（/dsh-grid-ui/*），请查看控制台');
      return false;
    }
  }

  function injectCss() {
    if (!ui.cssText) return;
    var style = el('style');
    style.id = 'dshgu-style';
    style.textContent = ui.cssText;
    document.head.appendChild(style);
  }

  // ==========================================================================
  // DOM 构建
  // ==========================================================================

  function buildDom() {
    rootEl = el('div', 'dshgu-root');
    rootEl.id = 'dshgu-root';

    gridEl = el('div', 'dshgu-grid');

    windowsEl = el('div', 'dshgu-windows');

    ballEl = el('button', 'dshgu-ball');
    ballEl.id = 'dshgu-ball';
    ballEl.type = 'button';
    ballEl.title = '切换自定义 UI 模式（Ctrl+Shift+R 强制回退）';
    ballEl.setAttribute('aria-label', '切换自定义 UI 模式');

    var head = el('div', 'dshgu-ball-head');
    var icon = el('span');
    icon.textContent = '⌗';
    icon.style.fontSize = '17px';
    icon.style.lineHeight = '1';
    ballCountEl = el('span', 'dshgu-ball-count');
    ballCountEl.textContent = '0';
    head.appendChild(icon);
    head.appendChild(ballCountEl);

    // 页控件：只在自定义模式下显示（CSS 控制），因此这里全部建好
    var pager = el('div', 'dshgu-ball-pager');
    var prevBtn = el('button', 'dshgu-page-btn');
    prevBtn.type = 'button';
    prevBtn.textContent = '▲';
    prevBtn.title = '上一页';
    prevBtn.addEventListener('click', function (event) {
      event.stopPropagation();
      gotoPage(ui.page - 1);
    });

    ballPageEl = el('span', 'dshgu-page-label');
    ballPageEl.textContent = '1';

    var nextBtn = el('button', 'dshgu-page-btn');
    nextBtn.type = 'button';
    nextBtn.textContent = '▼';
    nextBtn.title = '下一页';
    nextBtn.addEventListener('click', function (event) {
      event.stopPropagation();
      gotoPage(ui.page + 1);
    });

    var addBtn = el('button', 'dshgu-page-btn dshgu-page-add');
    addBtn.type = 'button';
    addBtn.textContent = '＋';
    addBtn.title = '新建一页（空白页）';
    addBtn.addEventListener('click', function (event) {
      event.stopPropagation();
      void newPage();
    });

    var delBtn = el('button', 'dshgu-page-btn dshgu-page-del');
    delBtn.type = 'button';
    delBtn.textContent = '🗑';
    delBtn.title = '删除当前页（2 秒内再点一次确认）';
    delBtn.addEventListener('click', function (event) {
      event.stopPropagation();
      void deleteCurrentPage(delBtn);
    });

    var gearBtn = el('button', 'dshgu-page-btn dshgu-page-gear');
    gearBtn.type = 'button';
    gearBtn.textContent = '⚙';
    gearBtn.title = '插件设置（安全审批）';
    gearBtn.addEventListener('click', function (event) {
      event.stopPropagation();
      try {
        openSettings();
      } catch (error) {
        toast('设置面板出错：' + (error && error.message ? error.message : String(error)));
      }
    });

    pager.appendChild(prevBtn);
    pager.appendChild(ballPageEl);
    pager.appendChild(nextBtn);
    pager.appendChild(addBtn);
    pager.appendChild(delBtn);
    pager.appendChild(gearBtn);

    ballEl.appendChild(head);
    ballEl.appendChild(pager);

    rootEl.appendChild(gridEl);
    rootEl.appendChild(windowsEl);
    rootEl.appendChild(ballEl);
    document.body.appendChild(rootEl);

    // 拖动 + 点击切换（内部会恢复上次保存的位置）
    wireBallInteractions();
    updateBallLabel();
  }

  function updateBallLabel() {
    // 只有一页时，▲▼/页码/删除都没有意义：隐藏，只留「＋新建页」
    var single = ui.pages.length <= 1;
    if (rootEl) rootEl.classList.toggle('dshgu-single-page', single);
    if (ballPageEl) {
      var page = ui.pages[ui.page];
      var name = page && typeof page.name === 'string' ? page.name : '';
      ballPageEl.textContent = single ? '1 页' : (ui.page + 1) + '/' + pageCount() + (name ? ' ' + name : '');
      ballPageEl.title = name || '第 ' + (ui.page + 1) + ' 页';
    }
    if (ballCountEl) {
      var count = 0;
      ui.windows.forEach(function (runtime) {
        if (runtime.kind !== 'panel') count += 1;
      });
      ballCountEl.textContent = String(count);
    }
  }

  // ==========================================================================
  // 模式切换
  // ==========================================================================

  /**
   * 切换模式。
   * @param {boolean} next 是否进入自定义模式
   * @param {boolean} [persist] 是否把这次切换记成「用户的偏好」。
   *   自动切换（首次出现窗口）传 false —— 那种情况不该覆盖用户手动选择过的原版模式。
   */
  function setCustom(next, persist) {
    ui.custom = Boolean(next);
    if (persist !== false) {
      ui.explicit = true;
      rememberMode(ui.custom);
    }
    // 需求 3.6：自定义模式隐藏 DSH 原版界面（CSS 类 + display:none）
    rootEl.classList.toggle('dshgu-custom', ui.custom);
    document.body.classList.toggle('dshgu-custom-mode', ui.custom);
    if (!ui.custom) closePanel(false);
    if (ui.custom) pollNow();
    // 蓝球和绿胶囊的宽高不一样，切换模式后要把球按新尺寸重新贴回原来那条边
    if (ballEl) {
      var pinned = ballPinnedEdge || ballHiddenEdge;
      if (pinned) {
        reanchorBall(pinned);
        if (ballHiddenEdge) hideBallAt(pinned);
      }
    }
  }

  /** 需求 3.6 / 验收 7：任何情况下强制回到原版界面 */
  function forceExit(reason) {
    if (!ui.custom) return;
    setCustom(false);
    toast(reason || '已切回 DSH 原版界面');
  }

  // ==========================================================================
  // 画布页
  // ==========================================================================

  function pageCount() {
    return ui.pages.length > 0 ? ui.pages.length : 1;
  }

  function applyPages(pages) {
    if (!Array.isArray(pages)) return;
    ui.pages = pages;
    if (ui.page >= ui.pages.length) ui.page = Math.max(0, ui.pages.length - 1);
    updateBallLabel();
  }

  /** 切到某一页（纯前端操作，立即重绘） */
  function gotoPage(index) {
    var target = Math.min(Math.max(0, index), pageCount() - 1);
    if (target === ui.page) return;
    ui.page = target;
    savePage(target);
    // 翻页不再销毁窗口：其它页的窗口留在 DOM 里只是隐藏 —— 这样正在播放的
    // 音频 / 定时器（宣传片自动翻页、实时监看）在切页后不会断掉。
    if (ui.lastPayload) applyServerState(ui.lastPayload, true);
    updateBallLabel();
    // 放映中：翻到新页就重新安排这一页的上幕顺序与自动翻页
    if (filmBase().on) filmEnterPage();
    if (ui.serverState) broadcast();
  }

  async function newPage() {
    try {
      var response = await postAction('page_new', {}, { local: false });
      if (response && response.ok && typeof response.pages !== 'undefined') {
        applyPages(response.pages);
      }
      // 跳到新页（如果服务端返回了页索引就用它，否则用末尾）
      var target =
        response && typeof response.state === 'object' && Array.isArray(response.state.pages)
          ? response.state.pages.length - 1
          : pageCount() - 1;
      gotoPage(target);
      toast('已新建第 ' + (target + 1) + ' 页');
    } catch (error) {
      toast('新建页失败：' + (error && error.message ? error.message : error));
    }
  }

  async function deleteCurrentPage(button) {
    if (pageCount() <= 1) {
      toast('至少保留一页，无法删除');
      return;
    }
    var now = Date.now();
    if (now - deleteArmed > 2000) {
      deleteArmed = now;
      if (button) {
        button.classList.add('dshgu-page-del-armed');
        window.setTimeout(function () {
          button.classList.remove('dshgu-page-del-armed');
        }, 2000);
      }
      toast('再点一次删除第 ' + (ui.page + 1) + ' 页（该页窗口会一起删除）');
      return;
    }
    deleteArmed = 0;
    if (button) button.classList.remove('dshgu-page-del-armed');
    try {
      var response = await postAction('page_delete', { index: ui.page }, { local: false });
      if (response && response.ok) {
        if (response.state && Array.isArray(response.state.pages)) {
          applyPages(response.state.pages);
        }
        ui.page = Math.min(ui.page, pageCount() - 1);
        savePage(ui.page);
        teardownWindows();
        await pollNow();
        toast('已删除一页' + (response.removedWindows ? '（含 ' + response.removedWindows + ' 个窗口）' : ''));
      } else {
        toast((response && response.error) || '删除页失败');
      }
    } catch (error) {
      toast('删除页失败：' + (error && error.message ? error.message : error));
    }
  }

  // ==========================================================================
  // 窗口生命周期
  // ==========================================================================

  function positionWindow(runtime, meta) {
    runtime.meta = meta;
    var style = runtime.el.style;
    // 需求 3.1：left/top/width/height 全部按 200 格换算成百分比
    style.left = (meta.x1 / 200) * 100 + '%';
    style.top = (meta.y1 / 200) * 100 + '%';
    style.width = ((meta.x2 - meta.x1) / 200) * 100 + '%';
    style.height = ((meta.y2 - meta.y1) / 200) * 100 + '%';
  }

  /** 把 AI 生成的 HTML 包装成完整文档，并在 <head> 最前面注入 bridge。 */
  function wrapHtml(html) {
    var bridgeTag = '<script>' + ui.bridgeText + '</' + 'script>';
    var head = '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">';

    if (/<html[\s>]/i.test(html)) {
      if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head[^>]*>/i, function (match) {
          return match + head + bridgeTag;
        });
      }
      // 有 <html> 但没有 <head>：补一个
      return html.replace(/<html[^>]*>/i, function (match) {
        return match + '<head>' + head + bridgeTag + '</head>';
      });
    }

    // 只给了 body 内部内容：包成完整文档
    return (
      '<!doctype html><html><head>' +
      head +
      bridgeTag +
      '</head><body>' +
      html +
      '</body></html>'
    );
  }

  function markReady(runtime) {
    if (!runtime) return;
    runtime.ready = true;
    if (runtime.timer) {
      window.clearTimeout(runtime.timer);
      runtime.timer = null;
    }
    runtime.el.classList.remove('dshgu-window-broken');
    if (ui.serverState) pushState(runtime, ui.serverState);
    // 页面可能一上来就要渲染模型/权限下拉框：目录还没拉过就补一次
    if (!ui.catalog) void refreshCatalog();
  }

  function showError(runtime, message) {
    runtime.el.classList.add('dshgu-window-broken');
    var existing = runtime.el.querySelector('.dshgu-window-error');
    if (existing) existing.remove();
    var panel = el('div', 'dshgu-window-error');
    var text = el('div');
    text.textContent = message;
    var retry = el('button');
    retry.type = 'button';
    retry.textContent = '重新加载';
    retry.addEventListener('click', function () {
      panel.remove();
      // 重置 revision 强制重新拉取 HTML
      runtime.rev = -1;
      pollNow();
    });
    panel.appendChild(text);
    panel.appendChild(retry);
    runtime.el.appendChild(panel);
  }

  function makeIframe(meta) {
    var iframe = el('iframe', 'dshgu-window-iframe');
    if (meta.url) {
      // 远程网页窗口：这是别人的站点，给它 allow-same-origin 才能正常跑
      // （它的源是站点自己的源，拿不到 DSH 的 DOM，父子之间互不可见）。
      // allow-popups 保留：target=_blank 的链接由 Host 侧（主进程）改写成就地跳转，
      // 见 host/electron.js 的 installWindowOpenRedirector()。
      iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
      iframe.setAttribute('referrerpolicy', 'no-referrer-when-downgrade');
      iframe.setAttribute('allow', 'fullscreen; clipboard-read; clipboard-write');
      iframe.classList.add('dshgu-window-iframe-remote');
    } else {
      // 需求 3.3：sandbox 只给 allow-scripts allow-forms，绝不加 allow-same-origin
      iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
    }
    iframe.title = 'DSH 自定义窗口 ' + meta.id;
    return iframe;
  }

  /** 网址窗口的「回起始页」小工具条：只给真的有 url 的窗口用 */
  function makeUrlbar(runtime) {
    var bar = el('div', 'dshgu-urlbar');
    var host = '';
    try {
      host = new URL(runtime.meta && runtime.meta.url ? runtime.meta.url : '').host;
    } catch (error) {
      host = '';
    }
    var label = el('span', 'dshgu-urlbar-host');
    label.textContent = host;
    label.title = runtime.meta && runtime.meta.url ? runtime.meta.url : '';

    var home = el('button', 'dshgu-urlbar-btn');
    home.type = 'button';
    home.textContent = '⌂';
    home.title = '回到最初传入的网址（迷路了就点这里）';
    home.addEventListener('click', function (event) {
      event.stopPropagation();
      reopenRemote(runtime);
    });

    bar.appendChild(label);
    bar.appendChild(home);
    return bar;
  }

  /** 丢掉当前 iframe，按最初传入的 url 重新开一个（跨域页面读不到 location，只能重建） */
  function reopenRemote(runtime) {
    var meta = runtime.meta;
    if (!meta || !meta.url || !runtime.iframe) return;
    var next = makeIframe(meta);
    try {
      if (runtime.iframe.parentNode) runtime.iframe.parentNode.replaceChild(next, runtime.iframe);
    } catch (error) {
      /* 测试桩没有 replaceChild */
    }
    runtime.iframe = next;
    runtime.ready = true;
    next.src = meta.url;
    toast('已回到起始页 ' + (function () {
      try {
        return new URL(meta.url).host;
      } catch (error) {
        return '';
      }
    })());
  }

  /** 窗口内容来源变化时同步「回起始页」按钮的可见性 */
  function syncUrlbar(runtime, meta) {
    runtime.meta = meta;
    var hasUrl = Boolean(meta.url);
    if (!runtime.urlbar && hasUrl) {
      runtime.urlbar = makeUrlbar(runtime);
      runtime.el.appendChild(runtime.urlbar);
    }
    if (!runtime.urlbar) return;
    runtime.urlbar.style.display = hasUrl ? '' : 'none';
    if (hasUrl) {
      var label = runtime.urlbar.querySelector('.dshgu-urlbar-host');
      if (label) {
        try {
          label.textContent = new URL(meta.url).host;
          label.title = meta.url;
        } catch (error) {
          label.textContent = '';
        }
      }
    }
  }

  /** 创建当前页上的一个窗口 / 按钮 */
  function createWindow(meta) {
    var kind = meta.kind || 'window';
    var container = el('div', 'dshgu-window');
    container.dataset.id = meta.id;
    container.dataset.kind = kind;

    var runtime = {
      id: meta.id,
      kind: kind,
      el: container,
      iframe: null,
      rev: -1,
      ready: false,
      timer: null,
      html: ''
    };

    if (kind === 'button') {
      container.classList.add('dshgu-window-button');
      var button = el('button', 'dshgu-btn');
      button.type = 'button';
      button.textContent = meta.text || meta.title || meta.id;
      button.title = '点击打开面板：' + (meta.targetId || meta.id);
      button.addEventListener('click', function () {
        void openPanel(meta.targetId || meta.id);
      });
      container.appendChild(button);

      var closeBtn = el('button', 'dshgu-window-close');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.title = '删除该按钮';
      closeBtn.addEventListener('click', function (event) {
        event.stopPropagation();
        removeWindowOnHost(meta.id);
      });
      container.appendChild(closeBtn);

      windowsEl.appendChild(container);
      positionWindow(runtime, meta);
      ui.windows.set(meta.id, runtime);
      if (filmBase().on && meta.page === ui.page) addCurtain(runtime);
      return runtime;
    }

    // 普通窗口
    var iframe = makeIframe(meta);
    runtime.iframe = iframe;

    var close = el('button', 'dshgu-window-close');
    close.type = 'button';
    close.textContent = '×';
    close.title = '删除该窗口';
    close.addEventListener('click', function () {
      removeWindowOnHost(meta.id);
    });

    var tag = el('span', 'dshgu-window-tag');
    tag.textContent = meta.id;

    container.appendChild(iframe);
    container.appendChild(close);
    container.appendChild(tag);
    syncUrlbar(runtime, meta);
    windowsEl.appendChild(container);

    positionWindow(runtime, meta);
    ui.windows.set(meta.id, runtime);
    // 放映中新建的窗口先盖上黑幕，等它自己的上幕时间点再揭开
    if (filmBase().on && meta.page === ui.page) addCurtain(runtime);
    loadWindowHtml(runtime, meta);
    return runtime;
  }

  /** 在 srcdoc 窗口与网址窗口之间切换时，换一个新的 iframe（沙箱策略不同） */
  function ensureIframeMode(runtime, meta) {
    var wantRemote = Boolean(meta.url);
    var isRemote = Boolean(runtime.remote);
    if (!runtime.iframe || wantRemote === isRemote) return;
    var next = makeIframe(meta);
    try {
      if (runtime.iframe.parentNode) runtime.iframe.parentNode.replaceChild(next, runtime.iframe);
    } catch (error) {
      /* 测试桩没有 replaceChild 时跳过，直接换引用 */
    }
    runtime.iframe = next;
  }

  function loadWindowHtml(runtime, meta) {
    if (runtime.rev === meta.rev) return;
    if (!runtime.iframe) return;
    runtime.rev = meta.rev;
    runtime.ready = false;
    ensureIframeMode(runtime, meta);
    syncUrlbar(runtime, meta);

    // 网址窗口：不拉 HTML、不注入 bridge，直接让浏览器加载远程页面。
    // 这类窗口不能调 dsh.*（页面不属于我们），把 ready 直接置真，免得超时兜底误报。
    if (meta.url) {
      if (runtime.timer) {
        window.clearTimeout(runtime.timer);
        runtime.timer = null;
      }
      runtime.html = '';
      runtime.remote = meta.url;
      try {
        runtime.iframe.removeAttribute('srcdoc');
      } catch (error) {
        /* 老 DOM / 测试桩没有 removeAttribute */
      }
      runtime.iframe.src = meta.url;
      runtime.ready = true;
      return;
    }
    runtime.remote = '';
    try {
      runtime.iframe.removeAttribute('src');
    } catch (error) {
      /* 同上 */
    }

    var url = BASE + '/window?id=' + encodeURIComponent(meta.id) + '&rev=' + meta.rev;
    fetchText(url)
      .then(function (text) {
        var payload;
        try {
          payload = JSON.parse(text);
        } catch (error) {
          throw new Error('窗口数据解析失败');
        }
        if (!payload.ok) throw new Error(payload.error || '窗口数据不可用');
        runtime.html = payload.html;
        runtime.iframe.srcdoc = wrapHtml(payload.html);

        // 崩溃兜底：超过 READY_TIMEOUT_MS 仍未收到 dsh-ready，就判定 iframe 挂了
        if (runtime.timer) window.clearTimeout(runtime.timer);
        runtime.timer = window.setTimeout(function () {
          if (runtime.ready) return;
          showError(runtime, '窗口内容加载超时（可能包含无法执行的脚本）。');
        }, READY_TIMEOUT_MS);
      })
      .catch(function (error) {
        showError(runtime, '窗口加载失败：' + (error && error.message ? error.message : error));
      });
  }

  function destroyWindow(id) {
    var runtime = ui.windows.get(id);
    if (!runtime) return;
    if (runtime.timer) window.clearTimeout(runtime.timer);
    // 需求 7：安全销毁 —— 先把 srcdoc 置空，再移除节点
    try {
      if (runtime.iframe) runtime.iframe.srcdoc = '<!doctype html><html><body></body></html>';
    } catch (error) {
      /* ignore */
    }
    runtime.el.remove();
    ui.windows.delete(id);
  }

  /** 清掉所有已渲染窗口（重建时用） */
  function teardownWindows() {
    Array.from(ui.windows.keys()).forEach(destroyWindow);
    ui.windows.clear();
  }

  /**
   * 淘汰多余的「隐藏窗口」。
   *
   * 翻页保留窗口是为了让音频/定时器活下来，但不能无限留着 —— 每个 iframe
   * 都是一份真实的文档。超过 MAX_HIDDEN_WINDOWS 就按隐藏时间先淘汰最老的。
   */
  function evictHiddenWindows() {
    var hidden = [];
    ui.windows.forEach(function (runtime, id) {
      if (runtime.hiddenPage) hidden.push({ id: id, at: runtime.hiddenAt || 0 });
    });
    if (hidden.length <= MAX_HIDDEN_WINDOWS) return;
    hidden.sort(function (a, b) {
      return a.at - b.at;
    });
    var overflow = hidden.length - MAX_HIDDEN_WINDOWS;
    for (var i = 0; i < overflow; i += 1) destroyWindow(hidden[i].id);
  }

  function removeWindowOnHost(id) {
    fetch(BASE + '/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: id, sessionId: currentSessionId() })
    })
      .then(function () {
        return pollNow();
      })
      .catch(function (error) {
        toast('删除窗口失败：' + error);
      });
  }

  // ==========================================================================
  // 全屏面板
  // ==========================================================================

  /** 打开一个窗口 / 面板到全屏层 */
  async function openPanel(id, notifyHost) {
    if (ui.panel && ui.panel.id === id) return;
    closePanel(false);

    var layer = el('div', 'dshgu-panel');
    var body = el('div', 'dshgu-panel-body');
    var meta = { id: id };
    var iframe = makeIframe(meta);
    var close = el('button', 'dshgu-panel-close');
    close.type = 'button';
    close.textContent = '×';
    close.title = '关闭面板（Esc）';
    close.addEventListener('click', function () {
      closePanel(true);
    });

    var title = el('div', 'dshgu-panel-title');
    title.textContent = id;

    body.appendChild(iframe);
    body.appendChild(title);
    body.appendChild(close);
    layer.appendChild(body);
    rootEl.insertBefore(layer, ballEl);

    var runtime = {
      id: id,
      kind: 'panel',
      el: layer,
      iframe: iframe,
      rev: -1,
      ready: false,
      timer: null,
      html: ''
    };
    ui.panel = { id: id, runtime: runtime, el: layer };

    if (notifyHost) {
      void postAction('open_panel', { windowId: id }, { local: false }).catch(function () {});
    }

    try {
      var text = await fetchText(BASE + '/window?id=' + encodeURIComponent(id));
      var payload = JSON.parse(text);
      if (!payload.ok) throw new Error(payload.error || '面板内容不可用');
      // 安全边界：只有 kind=panel 的窗口允许全屏打开，普通窗口想全屏必须由用户点击按钮触发
      if (payload.kind && payload.kind !== 'panel') {
        throw new Error('「' + (payload.title || id) + '」不是面板（kind=panel），不能全屏打开');
      }
      runtime.rev = payload.rev;
      runtime.html = payload.html;
      title.textContent = payload.title || id;
      if (payload.url) {
        // 网址型面板：直接加载远程页面（不注入 bridge，ready 直接置真）
        runtime.remote = payload.url;
        iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
        iframe.classList.add('dshgu-window-iframe-remote');
        iframe.removeAttribute('srcdoc');
        iframe.src = payload.url;
        runtime.ready = true;
      } else {
        iframe.srcdoc = wrapHtml(payload.html);
        runtime.timer = window.setTimeout(function () {
          if (runtime.ready) return;
          showPanelError('面板内容加载超时。');
        }, READY_TIMEOUT_MS);
      }
    } catch (error) {
      showPanelError('面板加载失败：' + (error && error.message ? error.message : error));
    }
  }

  function showPanelError(message) {
    if (!ui.panel) return;
    var node = el('div', 'dshgu-panel-error');
    node.textContent = message;
    ui.panel.el.appendChild(node);
  }

  /** 关闭全屏面板 */
  function closePanel(notifyHost) {
    if (!ui.panel) return;
    try {
      if (ui.panel.runtime.iframe) {
        ui.panel.runtime.iframe.srcdoc = '<!doctype html><html><body></body></html>';
      }
    } catch (error) {
      /* ignore */
    }
    if (ui.panel.runtime.timer) window.clearTimeout(ui.panel.runtime.timer);
    ui.panel.el.remove();
    ui.panel = null;
    if (notifyHost) void postAction('close_panel', {}, { local: false }).catch(function () {});
  }

  // ==========================================================================
  // 与 Host 的同步
  // ==========================================================================

  function applyServerState(payload, force) {
    if (!payload || payload.ok !== true) return;
    // force 只影响「是否用服务端页号覆盖本地页号」，历史参数保留以免调用方改动
    void force;
    ui.lastPayload = payload;
    ui.serverState = payload.state || null;
    ui.revision = payload.revision;

    // 页列表：state.pages 优先（含名字），payload.pages 兜底
    var pages =
      payload.state && Array.isArray(payload.state.pages)
        ? payload.state.pages
        : Array.isArray(payload.pages)
          ? payload.pages
          : [];
    if (pages.length > 0) applyPages(pages);

    // AI 刚在某页创建了窗口：自动翻到那一页，免得用户「什么都看不到」
    var focus = ui.serverState && ui.serverState.focusPage;
    if (focus && typeof focus.at === 'number' && focus.at !== ui.focusAt) {
      ui.focusAt = focus.at;
      if (typeof focus.page === 'number' && focus.page !== ui.page) {
        gotoPage(focus.page);
        return; // gotoPage 内部会用同一份 payload 重绘，避免重复渲染
      }
    }

    var list = Array.isArray(payload.windows) ? payload.windows : [];
    var seen = new Set();

    for (var i = 0; i < list.length; i += 1) {
      var meta = list[i];
      // 面板类型不在网格上渲染
      if (meta.kind === 'panel') continue;
      var runtime = ui.windows.get(meta.id);
      var onCurrentPage = meta.page === ui.page;

      // 只「按需创建」当前页的窗口，但已经创建过的窗口切页后不销毁（隐藏起来）。
      // 这样既保住了 iframe 里的音频 / 定时器 / 状态，又不会在打开时就为
      // 20 页 × 10 个窗口全部建 iframe。
      if (!runtime) {
        if (!onCurrentPage) continue;
        seen.add(meta.id);
        createWindow(meta);
        runtime = ui.windows.get(meta.id);
      } else if (runtime.kind !== (meta.kind || 'window')) {
        destroyWindow(meta.id);
        if (!onCurrentPage) continue;
        seen.add(meta.id);
        createWindow(meta);
        runtime = ui.windows.get(meta.id);
      } else {
        seen.add(meta.id);
        positionWindow(runtime, meta);
        if (runtime.iframe && runtime.rev !== meta.rev) loadWindowHtml(runtime, meta);
      }

      // 非当前页的窗口只隐藏（不销毁）：保住 iframe 里的音频、定时器和状态
      if (runtime && runtime.el) {
        if (runtime.hiddenPage !== !onCurrentPage) {
          runtime.hiddenPage = !onCurrentPage;
          runtime.el.style.display = onCurrentPage ? '' : 'none';
          if (!onCurrentPage) runtime.hiddenAt = Date.now();
        }
      }
    }

    Array.from(ui.windows.keys()).forEach(function (id) {
      if (!seen.has(id)) destroyWindow(id);
    });

    // 藏起来的窗口不占画面，但会吃内存：超过上限时按「最后可见时间」淘汰
    evictHiddenWindows();

    updateBallLabel();

    // 设置面板开着的时候，跟着轮询刷新助手状态与设备列表
    if (settingsEl) syncSettings();

    // 首次出现窗口时自动进入自定义模式（用户从未手动切换过的情况下），
    // 否则 AI 创建窗口后用户会“什么都看不到”。自动切换不写偏好（persist=false），
    // 免得把用户手动选过的「原版模式」覆盖掉。
    if (!ui.explicit && list.length > 0 && !ui.custom) {
      setCustom(true, false);
      toast('已自动进入自定义 UI 模式（Ctrl+Shift+R 或点击悬浮球返回原版界面）');
    }

    // 应用 Host 侧的面板打开状态（AI 通过 open_ui_panel / dsh.openPanel 触发）
    var openPanelState = ui.serverState && ui.serverState.openPanel;
    if (openPanelState && openPanelState.at && openPanelState.at !== ui.panelAt) {
      ui.panelAt = openPanelState.at;
      if (!ui.panel || ui.panel.id !== openPanelState.id) void openPanel(openPanelState.id, false);
    } else if (!openPanelState && ui.panelAt !== 0) {
      // Host 侧关闭了面板（AI 调了 close_ui_panel）——本地也要收起
      ui.panelAt = 0;
      if (ui.panel) closePanel(false);
    }

    // 把最新状态广播给所有已就绪的 iframe（含全屏面板）
    broadcast();

    // 有挂起的安全审批就在画布上弹卡片
    syncApproval();

    // 目录 5 分钟刷新一次（模型/权限很少变化），保证下拉框不会永远停在旧列表
    if (ui.windows.size > 0 && Date.now() - ui.catalogAt > 300000) void refreshCatalog();
  }

  async function pollNow() {
    if (ui.polling) return;
    ui.polling = true;
    try {
      var response = await fetch(BASE + '/state', { cache: 'no-store' });
      if (!response.ok) {
        if (!ui.pollBlocked) {
          ui.pollBlocked = true;
          console.warn('[dsh-grid-ui] /state 被拒绝：HTTP ' + response.status);
          toast('dsh-grid-ui：状态接口返回 HTTP ' + response.status + '（详见控制台）');
        }
        return;
      }
      ui.pollBlocked = false;
      var payload = await response.json();
      applyServerState(payload);
    } catch (error) {
      // Host 暂时不可用：保持现状，等下一轮
    } finally {
      ui.polling = false;
    }
  }

  /** 当前状态快照（在 Host 推送的基础上叠加纯前端字段） */
  // ==========================================================================
  // 放映模式（宣传片）：先黑屏「引子」，再逐窗上幕，最后自动翻页
  // ==========================================================================
  var filmTimerIds = [];
  var filmIntroEl = null;

  function filmBase() {
    if (!ui.film) ui.film = { on: false, spacing: 2400, hold: 3600 };
    return ui.film;
  }

  function filmClearTimers() {
    filmTimerIds.forEach(function (id) {
      window.clearTimeout(id);
    });
    filmTimerIds = [];
  }

  function filmLater(fn, ms) {
    var id = window.setTimeout(function () {
      filmTimerIds = filmTimerIds.filter(function (x) {
        return x !== id;
      });
      fn();
    }, ms);
    filmTimerIds.push(id);
    return id;
  }

  /** 当前页要上幕的窗口，按「从上到下、从左到右」排序 */
  function filmOrder() {
    var found = [];
    ui.windows.forEach(function (runtime) {
      if (runtime.meta && runtime.meta.page === ui.page) found.push(runtime);
    });
    found.sort(function (a, b) {
      var ay = a.meta.y1 || 0;
      var by = b.meta.y1 || 0;
      if (ay !== by) return ay - by;
      return (a.meta.x1 || 0) - (b.meta.x1 || 0);
    });
    return found;
  }

  function addCurtain(runtime) {
    if (!runtime || !runtime.el || runtime.curtain) return;
    var curtain = el('div', 'dshgu-curtain');
    runtime.el.appendChild(curtain);
    runtime.curtain = curtain;
  }

  function dropCurtain(runtime) {
    if (!runtime || !runtime.curtain) return;
    var node = runtime.curtain;
    runtime.curtain = null;
    node.classList.add('dshgu-curtain-out');
    window.setTimeout(function () {
      if (node.parentNode) node.parentNode.removeChild(node);
    }, 620);
  }

  function removeFilmIntro() {
    if (!filmIntroEl) return;
    var node = filmIntroEl;
    filmIntroEl = null;
    if (node.parentNode) node.parentNode.removeChild(node);
  }

  function showFilmIntro(title, subtitle, ms) {
    removeFilmIntro();
    var wrap = el('div', 'dshgu-film-intro');
    var t = el('div', 'dshgu-film-intro-title');
    t.textContent = title;
    var s = el('div', 'dshgu-film-intro-sub');
    s.textContent = subtitle;
    wrap.appendChild(t);
    wrap.appendChild(s);
    // 必须挂在 dshgu-root 里面：自定义模式会把 body 的其它子节点全部 display:none
    (rootEl || document.body).appendChild(wrap);
    filmIntroEl = wrap;
    filmLater(function () {
      if (wrap.classList) wrap.classList.add('dshgu-film-intro-out');
    }, Math.max(0, ms - 700));
    filmLater(removeFilmIntro, ms);
  }

  /** 给当前页的每个窗口安排「上幕」时间点，并在最后收尾后自动翻页 */
  function filmEnterPage() {
    var film = filmBase();
    if (!film.on) return;
    filmClearTimers();
    var items = filmOrder();
    var spacing = Math.max(400, film.spacing || 2400);
    items.forEach(function (runtime, index) {
      addCurtain(runtime);
      filmLater(function () {
        dropCurtain(runtime);
      }, 240 + index * spacing);
    });
    var hold = Math.max(800, film.hold || 3600);
    filmLater(filmAdvance, 240 + Math.max(0, items.length - 1) * spacing + hold);
  }

  function filmAdvance() {
    var film = filmBase();
    if (!film.on) return;
    if (ui.page < pageCount() - 1) {
      gotoPage(ui.page + 1);
    } else {
      filmStop('放映结束');
    }
  }

  function filmStart(payload) {
    var film = filmBase();
    if (film.on) return { ok: true, film: { on: true }, page: ui.page, pageCount: pageCount() };
    var options = payload || {};
    film.spacing = typeof options.spacing === 'number' ? options.spacing : 2400;
    film.hold = typeof options.hold === 'number' ? options.hold : 3600;
    // 指定起始页时先跳过去（放映总是从第一幕开始）
    if (typeof options.page === 'number') {
      gotoPage(options.page);
    }
    film.on = true;
    var introMs = typeof options.introMs === 'number' ? options.introMs : 3600;
    showFilmIntro(
      options.title || 'dsh-grid-ui',
      options.subtitle || '把界面，捏成任何形状',
      introMs
    );
    if (introMs > 0) filmLater(filmEnterPage, introMs);
    else filmEnterPage();
    broadcast();
    return { ok: true, film: { on: true }, page: ui.page, pageCount: pageCount() };
  }

  function filmStop(reason) {
    var film = filmBase();
    var wasOn = film.on;
    film.on = false;
    filmClearTimers();
    removeFilmIntro();
    ui.windows.forEach(function (runtime) {
      dropCurtain(runtime);
    });
    if (reason && wasOn) toast(reason);
    if (wasOn) broadcast();
    return { ok: true, film: { on: false } };
  }

  function stateFor(runtime) {
    var base = ui.serverState ? Object.assign({}, ui.serverState) : {};
    base.pages = ui.pages;
    base.currentPage = ui.page;
    base.pageCount = pageCount();
    base.windowId = runtime && runtime.id ? runtime.id : undefined;
    base.windowKind = runtime && runtime.kind ? runtime.kind : undefined;
    base.sessionId = currentSessionId() || base.sessionId || null;
    base.openPanel = ui.panel ? { id: ui.panel.id } : null;
    base.film = {
      on: Boolean(filmBase().on),
      spacing: filmBase().spacing,
      hold: filmBase().hold
    };
    if (ui.catalog) base.catalog = ui.catalog;
    base.lastAction = ui.lastAction;
    if (ui.lastError) base.lastError = ui.lastError;
    return base;
  }

  function broadcast() {
    ui.windows.forEach(function (runtime) {
      if (runtime.ready) pushState(runtime, ui.serverState);
    });
    if (ui.panel && ui.panel.runtime.ready) pushState(ui.panel.runtime, ui.serverState);
  }

  // ==========================================================================
  // 安全审批卡片（v0.8.0）
  //
  // 插件把用户设置成「开启安全审批」或「自动检测」时，页面里改模型 / 思考强度 /
  // 权限的请求会被 Host 拦下，挂成一条待确认的审批。这里把它画成画布底部的一张卡片，
  // 用户点「允许」才真的执行，点「拒绝」就丢弃。卡片挂在 rootEl 上，自定义模式下
  // 也不会被 body 的隐藏规则罩住。
  // ==========================================================================

  var approvalEl = null;
  var approvalBusy = false;

  function pendingApprovals() {
    var state = ui.serverState || (ui.lastPayload && ui.lastPayload.state) || null;
    var security = state && state.security ? state.security : null;
    // Host 明确返回单条（刚被拦下的那条）时优先用它，保证弹窗立刻出现
    if (ui.pendingApproval && ui.pendingApproval.id) {
      var still = security && Array.isArray(security.pending)
        ? security.pending.filter(function (item) {
            return item && item.id === ui.pendingApproval.id;
          })
        : [];
      if (still.length > 0 || !security) return [ui.pendingApproval];
    }
    return security && Array.isArray(security.pending) ? security.pending : [];
  }

  function syncApproval() {
    var list = pendingApprovals();
    var first = list[0];
    if (!first) {
      if (approvalEl && approvalEl.parentNode) approvalEl.parentNode.removeChild(approvalEl);
      approvalEl = null;
      if (ui.pendingApproval) ui.pendingApproval = null;
      return;
    }
    if (!approvalEl) {
      approvalEl = document.createElement('div');
      approvalEl.className = 'dshgu-approval';
      approvalEl.innerHTML =
        '<div class="dshgu-approval-title">安全审批</div>' +
        '<div class="dshgu-approval-body"></div>' +
        '<div class="dshgu-approval-pw" hidden>' +
        '<input type="password" class="dshgu-approval-input" autocomplete="off" placeholder="审批密码（没设置密码就不用填）" />' +
        '</div>' +
        '<div class="dshgu-approval-actions">' +
        '<button type="button" class="dshgu-approval-deny">拒绝</button>' +
        '<button type="button" class="dshgu-approval-allow">允许</button>' +
        '</div>' +
        '<div class="dshgu-approval-hint"></div>';
      (rootEl || document.body).appendChild(approvalEl);
      approvalEl.querySelector('.dshgu-approval-allow').addEventListener('click', function () {
        answerApproval(first && first.id, true);
      });
      approvalEl.querySelector('.dshgu-approval-deny').addEventListener('click', function () {
        answerApproval(first && first.id, false);
      });
    }
    var body = approvalEl.querySelector('.dshgu-approval-body');
    if (body) body.textContent = first.label || first.action || '插件请求更改 DSH 设置';
    var securityState = ui.serverState && ui.serverState.security ? ui.serverState.security : null;
    var pwBox = approvalEl.querySelector('.dshgu-approval-pw');
    if (pwBox) pwBox.hidden = !(securityState && securityState.passwordSet);
    var hint = approvalEl.querySelector('.dshgu-approval-hint');
    if (hint) {
      var mode = securityState ? securityState.mode : 'on';
      var base =
        mode === 'auto'
          ? '自动检测档：动作前 1 秒内没有点过鼠标，所以需要你确认。'
          : '你开启了安全审批，这类改动需要你点一次「允许」。';
      if (securityState && securityState.passwordSet) base += ' 已设审批密码：密码不对不会放行。';
      hint.textContent = base;
    }
    // 一条一个 id：按钮回调里重新读当前第一条，避免闭包拿到旧 id
    approvalEl.dataset.id = first.id;
    approvalEl.querySelector('.dshgu-approval-allow').onclick = function () {
      answerApproval(approvalEl.dataset.id, true);
    };
    approvalEl.querySelector('.dshgu-approval-deny').onclick = function () {
      answerApproval(approvalEl.dataset.id, false);
    };
  }

  async function answerApproval(id, allow) {
    if (!id || approvalBusy) return;
    var input = approvalEl ? approvalEl.querySelector('.dshgu-approval-input') : null;
    var password = allow === true && input ? input.value : '';
    approvalBusy = true;
    if (approvalEl) approvalEl.classList.add('dshgu-approval-busy');
    try {
      var result = await postAction('approve', { id: id, allow: allow === true, password: password });
      if (allow !== true) toast('已拒绝这次更改');
      else if (result && result.approved) toast('已允许：' + ((result.approval && result.approval.label) || '更改已执行'));
      ui.pendingApproval = null;
      if (input) input.value = '';
      adoptActionResult(result);
    } catch (error) {
      var message = error && error.message ? error.message : String(error);
      if (error && error.code === 'grid-ui/bad-password') {
        // 密码错了：请求还在 Host 里，卡片留着让用户重试，别把弹窗关掉
        toast(message);
        if (input) {
          input.value = '';
          input.focus();
        }
        if (approvalEl) approvalEl.classList.remove('dshgu-approval-busy');
        approvalBusy = false;
        return;
      }
      ui.pendingApproval = null;
      toast(message);
    } finally {
      approvalBusy = false;
      if (approvalEl) approvalEl.classList.remove('dshgu-approval-busy');
      syncApproval();
    }
  }


  // ==========================================================================
  // 插件设置面板（v0.8.1）
  //
  // 为什么在画布上而不是 DSH 的插件详情页：DSH NEXT 的「插件」页只渲染 bundle 的
  // 元信息（包含的组件 / 来源 / 版本），第三方 bundle 条目的 Config 表单在那里
  // 没有入口（只有内置插件的配置在「内置插件配置」里）。所以设置入口由画布自己提供：
  // 悬浮球分页区多一个 ⚙ 按钮，点开是三档单选，改完经 Host 落盘（见 host/store.js
  // 的 settings 表），重启后仍在。
  // ==========================================================================

  var settingsEl = null;

  var SECURITY_MODES = [
    { key: 'off', label: '关闭', hint: '和以前一样：页面改模型 / 思考强度 / 权限直接生效。' },
    { key: 'auto', label: '自动检测', hint: '动作前 1 秒内你点过鼠标就放行，否则弹卡片确认。' },
    { key: 'on', label: '开启', hint: '这三类改动一律弹卡片，你点「允许」才执行。' }
  ];

  function currentSecurityMode() {
    var state = ui.serverState || (ui.lastPayload && ui.lastPayload.state) || null;
    var security = state && state.security ? state.security : null;
    return security && typeof security.mode === 'string' ? security.mode : 'off';
  }

  function closeSettings() {
    if (settingsEl && settingsEl.parentNode) settingsEl.parentNode.removeChild(settingsEl);
    settingsEl = null;
  }

  function syncSettings() {
    if (!settingsEl) return;
    var mode = currentSecurityMode();
    var rows = settingsEl.querySelectorAll('.dshgu-settings-option');
    for (var i = 0; i < rows.length; i += 1) {
      var key = rows[i].getAttribute('data-mode');
      rows[i].classList.toggle('dshgu-settings-on', key === mode);
      var mark = rows[i].querySelector('.dshgu-settings-mark');
      if (mark) mark.textContent = key === mode ? '●' : '○';
    }
    renderDevices();
    renderActions();
    renderPassword();
  }

  /** 当前 security 快照（档位 / 设备 / 助手状态） */
  function currentSecurity() {
    var state = ui.serverState || (ui.lastPayload && ui.lastPayload.state) || null;
    return state && state.security ? state.security : null;
  }

  /**
   * 「信任的鼠标」（v0.9.1）：一个「启动鼠标助手」按钮 + 一个下拉菜单选信任的鼠标。
   * 助手没跑起来时只给按钮和原因，不抛一堆空列表让用户猜。
   */
  /** 设置面板里的功能入口：把 1.0 的新能力都做成按钮 */
  function renderActions() {
    var box = document.getElementById('dshgu-actions');
    if (!box) return;
    box.textContent = '';
    var immersiveOnNow = Boolean(document.fullscreenElement);
    var items = [
      {
        label: immersiveOnNow ? '退出沉浸模式' : '进入沉浸模式',
        hint: '整窗全屏、任务栏隐藏，Esc 退出（Ctrl+Shift+M）',
        run: function () { toggleImmersive(); syncSettings(); }
      },
      {
        label: ballHiddenEdge ? '取出悬浮球' : '把悬浮球收进屏幕边缘',
        hint: '只留一条 6px 细边，鼠标碰到边缘再滑出来（Ctrl+Shift+H）',
        run: function () { toggleBallHidden(); syncSettings(); }
      },
      {
        label: '在新窗口打开当前页（' + (ui.page + 1) + '）',
        hint: '只读视图，可以把不同画布并排摆到两块屏幕上',
        run: function () { postAction('open_view', { page: ui.page + 1 }); }
      },
      {
        label: '生成新手引导页',
        hint: '在画布末尾追加三页教程：开始 / Vibe Coding / Computer Use',
        run: async function () {
          try {
            var result = await postAction('create_guides', {});
            adoptActionResult(result);
            toast('已生成三页新手引导，用 ▲▼ 翻页查看');
          } catch (error) {
            toast(error && error.message ? error.message : String(error));
          }
        }
      }
    ];
    items.forEach(function (item) {
      var btn = el('button', 'dshgu-settings-action');
      var mark = el('span', 'dshgu-settings-action-mark');
      mark.textContent = item.label;
      var hint = el('span', 'dshgu-settings-action-hint');
      hint.textContent = item.hint;
      btn.appendChild(mark);
      btn.appendChild(hint);
      btn.addEventListener('click', function () {
        try {
          item.run();
        } catch (error) {
          toast(error && error.message ? error.message : String(error));
        }
      });
      box.appendChild(btn);
    });
  }

  function renderDevices() {
    if (!settingsEl) return;
    var box = settingsEl.querySelector('#dshgu-devices');
    if (!box) return;
    var security = currentSecurity();
    if (!security) {
      box.innerHTML = '<div class="dshgu-settings-hint">这一版 DSH 没有提供安全审批状态。</div>';
      return;
    }
    // 别在用户正操作下拉菜单时重绘，否则选到一半会被刷掉
    if (box.contains(document.activeElement) && document.activeElement !== document.body) return;

    var hid = security.hid || {};
    var devices = Array.isArray(security.devices) ? security.devices : [];
    var trusted = Array.isArray(security.trusted) ? security.trusted : [];
    var running = hid.status === 'running';
    var html = '';

    if (!running) {
      var why =
        hid.status === 'unavailable'
          ? '鼠标助手不可用：' + (hid.reason || '未知原因')
          : hid.status === 'starting'
            ? '鼠标助手正在启动…'
            : '鼠标助手没在运行，看不到鼠标设备。';
      html += '<div class="dshgu-settings-hint dshgu-settings-warn">' + escapeText(why) + '</div>';
      html +=
        '<button type="button" class="dshgu-device-start" id="dshgu-hid-start">' +
        (hid.status === 'starting' ? '启动中…' : '启动鼠标助手') +
        '</button>';
    } else {
      html += '<div class="dshgu-settings-hint">鼠标助手：运行中 · 已识别 ' + devices.length + ' 个鼠标</div>';
      var current = trusted.length > 0 ? trusted[0] : '';
      html += '<label class="dshgu-device-pick">信任的鼠标';
      html += '<select id="dshgu-device-select">';
      html += '<option value=""' + (current === '' ? ' selected' : '') + '>不限制（任何鼠标都算）</option>';
      for (var i = 0; i < devices.length; i += 1) {
        var device = devices[i];
        var label =
          device.label +
          '（点击 ' +
          String(device.clicks || 0) +
          ' 次' +
          (device.lastAgoMs === null || device.lastAgoMs === undefined
            ? ''
            : ' · 最近 ' + Math.round(device.lastAgoMs / 100) / 10 + 's 前') +
          '）';
        html +=
          '<option value="' +
          escapeAttr(device.id) +
          '"' +
          (current === device.id ? ' selected' : '') +
          '>' +
          escapeText(label) +
          '</option>';
      }
      html += '</select></label>';
      if (security.passwordSet) {
        html +=
          '<input type="password" class="dshgu-pw-input" id="dshgu-device-pw" autocomplete="off" placeholder="改信任的鼠标需要审批密码" />';
      }
      if (devices.length === 0) {
        html += '<div class="dshgu-settings-hint">还没看到鼠标设备 —— 动一下鼠标再看，或点下面的按钮重试。</div>';
      }
      html += '<button type="button" class="dshgu-device-start" id="dshgu-hid-restart">重新启动助手</button>';
    }

    var last = security.lastClick;
    if (last) {
      html +=
        '<div class="dshgu-settings-hint">最近一次点击：' +
        escapeText(last.label) +
        (last.injected ? '（脚本注入 · 不算数）' : '（真实点击）') +
        '</div>';
    }
    html +=
      '<div class="dshgu-settings-hint">' +
      (trusted.length > 0
        ? '自动检测只认这只鼠标的硬件点击；别的鼠标点了不算。'
        : '没选鼠标时，自动检测沿用浏览器里的点击判断。') +
      '</div>';

    if (box.__sig === html) return;
    box.__sig = html;
    box.innerHTML = html;

    var startBtn = box.querySelector('#dshgu-hid-start') || box.querySelector('#dshgu-hid-restart');
    if (startBtn) {
      startBtn.addEventListener('click', function () {
        void startHidHelper();
      });
    }
    var select = box.querySelector('#dshgu-device-select');
    if (select) {
      select.addEventListener('change', function (event) {
        void chooseTrustedDevice(event.currentTarget.value);
      });
    }
  }

  async function startHidHelper() {
    try {
      var result = await postAction('start_hid', {});
      adoptActionResult(result);
      var fresh = currentSecurity();
      toast(fresh && fresh.hid && fresh.hid.status === 'running' ? '鼠标助手已启动' : '正在启动鼠标助手…');
      syncSettings();
    } catch (error) {
      toast(error && error.message ? error.message : String(error));
    }
  }

  async function chooseTrustedDevice(id) {
    var ids = id ? [id] : [];
    var pwInput = settingsEl ? settingsEl.querySelector('#dshgu-device-pw') : null;
    var password = pwInput ? pwInput.value : '';
    try {
      var result = await postAction('set_trusted_devices', { ids: ids, password: password });
      adoptActionResult(result);
      if (pwInput) pwInput.value = '';
      syncSettings();
      toast(id ? '已信任这只鼠标' : '已设为不限制鼠标');
    } catch (error) {
      var message = error && error.message ? error.message : String(error);
      if (error && error.code === 'grid-ui/bad-password' && pwInput) {
        // 密码不对：把下拉框恢复成原来的选择，别让用户以为已经换了
        pwInput.value = '';
        pwInput.focus();
        syncSettings();
      }
      toast(message);
    }
  }

  /**
   * 「审批密码」（v0.9.2）：设了密码之后，点「允许」必须同时输入密码；
   * 改密码 / 关密码都要原密码；忘了密码只能拿「信任的鼠标」点 10 次解锁。
   */
  function renderPassword() {
    if (!settingsEl) return;
    var box = settingsEl.querySelector('#dshgu-password');
    if (!box) return;
    if (box.contains(document.activeElement) && document.activeElement !== document.body) return;
    var security = currentSecurity();
    if (!security) return;
    var set = Boolean(security.passwordSet);
    var clicks = Number(security.recoveryClicks || 0);
    var need = Number(security.recoveryNeed || 10);
    var html = '';

    if (!set) {
      html += '<div class="dshgu-settings-hint">没设密码：点「允许」就放行。</div>';
      html += '<input type="password" class="dshgu-pw-input" id="dshgu-pw-new" autocomplete="off" placeholder="设置审批密码（任意字符）" />';
      html += '<button type="button" class="dshgu-device-start" id="dshgu-pw-enable">启用密码</button>';
    } else {
      html += '<div class="dshgu-settings-hint dshgu-settings-warn">已启用：审批放行、修改、关闭都需要密码。</div>';
      html += '<input type="password" class="dshgu-pw-input" id="dshgu-pw-cur" autocomplete="off" placeholder="原密码" />';
      html += '<input type="password" class="dshgu-pw-input" id="dshgu-pw-next" autocomplete="off" placeholder="新密码（修改时填）" />';
      html += '<button type="button" class="dshgu-device-start" id="dshgu-pw-change">修改密码</button>';
      html += '<button type="button" class="dshgu-device-start" id="dshgu-pw-clear">关闭密码（需原密码）</button>';
      var deviceCount = Array.isArray(security.trusted) ? security.trusted.length : 0;
      html +=
        '<button type="button" class="dshgu-device-start dshgu-device-forgot" id="dshgu-pw-forgot">忘记密码？用信任的鼠标点 ' +
        need +
        ' 次（' +
        clicks +
        '/' +
        need +
        '）</button>';
      if (deviceCount === 0) {
        html += '<div class="dshgu-settings-hint dshgu-settings-warn">忘了密码要先在上面选一只「信任的鼠标」，脚本模拟的点击不算。</div>';
      }
    }

    if (box.__sig === html) return;
    box.__sig = html;
    box.innerHTML = html;

    var enable = box.querySelector('#dshgu-pw-enable');
    if (enable) {
      enable.addEventListener('click', function () {
        void submitPassword('set', '');
      });
    }
    var change = box.querySelector('#dshgu-pw-change');
    if (change) {
      change.addEventListener('click', function () {
        void submitPassword('set', 'current');
      });
    }
    var clear = box.querySelector('#dshgu-pw-clear');
    if (clear) {
      clear.addEventListener('click', function () {
        void submitPassword('clear', 'current');
      });
    }
    var forgot = box.querySelector('#dshgu-pw-forgot');
    if (forgot) {
      forgot.addEventListener('click', function () {
        void recoveryClick();
      });
    }
  }

  async function submitPassword(kind, mode) {
    var box = settingsEl ? settingsEl.querySelector('#dshgu-password') : null;
    var cur = box && box.querySelector('#dshgu-pw-cur');
    var next = box && box.querySelector('#dshgu-pw-new') || (box && box.querySelector('#dshgu-pw-next'));
    var password = next ? next.value : '';
    var current = mode === 'current' && cur ? cur.value : '';
    try {
      if (kind === 'clear') {
        var cleared = await postAction('clear_password', { current: current });
        adoptActionResult(cleared);
        toast('审批密码已关闭');
      } else {
        if (!password) {
          toast('密码不能为空');
          return;
        }
        var saved = await postAction('set_password', { current: current, password: password });
        adoptActionResult(saved);
        toast(mode === 'current' ? '审批密码已修改' : '审批密码已启用');
      }
      syncSettings();
    } catch (error) {
      toast(error && error.message ? error.message : String(error));
    }
  }

  async function recoveryClick() {
    try {
      var result = await postAction('recovery_click', {});
      adoptActionResult(result);
      if (result && result.cleared) toast('密码已清除（信任鼠标点满 ' + (result.need || 10) + ' 次）');
      else if (result) toast('恢复进度 ' + result.clicks + '/' + (result.need || 10));
      syncSettings();
    } catch (error) {
      toast(error && error.message ? error.message : String(error));
    }
  }

  function escapeText(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function escapeAttr(value) {
    return escapeText(value).replace(/"/g, '&quot;');
  }

  function openSettings() {
    if (settingsEl) {
      closeSettings();
      return;
    }
    settingsEl = document.createElement('div');
    settingsEl.className = 'dshgu-settings';
    var html =
      '<div class="dshgu-settings-title">插件设置<span class="dshgu-settings-close">✕</span></div>' +
      '<div class="dshgu-settings-sub">安全审批 · 决定插件里的页面能否直接改 DSH 的模型 / 思考强度 / 权限</div>';
    for (var i = 0; i < SECURITY_MODES.length; i += 1) {
      var item = SECURITY_MODES[i];
      html +=
        '<button type="button" class="dshgu-settings-option" data-mode="' +
        item.key +
        '">' +
        '<span class="dshgu-settings-mark">○</span>' +
        '<span class="dshgu-settings-text"><b>' +
        item.label +
        '</b><i>' +
        item.hint +
        '</i></span>' +
        '</button>';
    }
    html += '<div class="dshgu-settings-sect">信任的鼠标</div><div id="dshgu-devices"></div>';
    html += '<div class="dshgu-settings-sect">功能入口</div><div id="dshgu-actions"></div>';
    html += '<div class="dshgu-settings-sect">审批密码</div><div id="dshgu-password"></div>';
    html += '<div class="dshgu-settings-foot">改动立刻保存（存进画布数据，重启 DSH 后仍然是这个档位）。</div>';
    settingsEl.innerHTML = html;
    (rootEl || document.body).appendChild(settingsEl);

    settingsEl.querySelector('.dshgu-settings-close').addEventListener('click', function () {
      closeSettings();
    });
    var options = settingsEl.querySelectorAll('.dshgu-settings-option');
    for (var j = 0; j < options.length; j += 1) {
      options[j].addEventListener('click', function (event) {
        var key = event.currentTarget.getAttribute('data-mode');
        void chooseSecurityMode(key);
      });
    }
    syncSettings();
  }

  async function chooseSecurityMode(mode) {
    try {
      var result = await postAction('set_security_mode', { mode: mode });
      adoptActionResult(result);
      syncSettings();
      var label = mode;
      for (var i = 0; i < SECURITY_MODES.length; i += 1) {
        if (SECURITY_MODES[i].key === mode) label = SECURITY_MODES[i].label;
      }
      toast('安全审批已设为「' + label + '」');
    } catch (error) {
      toast(error && error.message ? error.message : String(error));
    }
  }

  function pushState(runtime, state) {
    var payload = stateFor(runtime);
    try {
      if (runtime.iframe && runtime.iframe.contentWindow) {
        runtime.iframe.contentWindow.postMessage({ type: 'dsh-state', state: payload }, '*');
      }
    } catch (error) {
      /* iframe 可能已被销毁 */
    }
  }

  /** 拉取模型 / 权限目录（Host 侧有 30s 缓存），完成后立刻广播给所有 iframe */
  async function refreshCatalog() {
    if (ui.catalogLoading) return;
    ui.catalogLoading = true;
    try {
      var response = await fetch(BASE + '/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: currentSessionId(),
          action: 'catalog',
          payload: {}
        })
      });
      if (!response.ok) return;
      var result = await response.json();
      if (result && result.catalog) {
        ui.catalog = result.catalog;
        ui.catalogAt = Date.now();
      }
      if (result && result.state) ui.serverState = result.state;
      broadcast();
    } catch (error) {
      /* 目录拉取失败不致命，下一轮再试 */
    } finally {
      ui.catalogLoading = false;
    }
  }

  // ==========================================================================
  // 消息桥：只接受我们自己的 iframe 发来的消息
  // ==========================================================================

  function findRuntimeBySource(source) {
    var found = null;
    ui.windows.forEach(function (runtime) {
      // 网址窗口加载的是别人的页面，不允许它驱动 dsh.* 指令
      if (runtime.remote) return;
      if (!found && runtime.iframe && runtime.iframe.contentWindow === source) found = runtime;
    });
    if (!found && ui.panel && !ui.panel.runtime.remote && ui.panel.runtime.iframe && ui.panel.runtime.iframe.contentWindow === source) {
      found = ui.panel.runtime;
    }
    return found;
  }

  /**
   * 统一的动作入口：先处理纯前端的动作（toast / 翻页 / 指定会话 / 面板），
   * 其余转发给 Host 的 POST /action。
   * @returns {Promise<object>} 结果对象
   */
  async function postAction(action, payload, options) {
    var local = options && options.local === true;

    if (action === 'toast') {
      toast(String((payload && payload.text) || ''));
      return { ok: true };
    }

    if (action === 'immersive') {
      var wantOn = payload && payload.on;
      if (wantOn === false) exitImmersive();
      else if (wantOn === true) await enterImmersive();
      else toggleImmersive();
      return { ok: true, immersive: Boolean(document.fullscreenElement) };
    }

    if (action === 'toggle_ball') {
      toggleBallHidden();
      return { ok: true, hidden: ballHiddenEdge };
    }

    if (action === 'open_view') {
      // 多窗口：先试真正的系统级新窗口，被拦就退回画中画窗口
      var pageIndex = payload && typeof payload.page === 'number' ? payload.page : (ui.page + 1);
      var url = window.location.origin + BASE + '/view?page=' + pageIndex;
      var opened = null;
      try {
        opened = window.open(url, '_blank', 'popup,width=1100,height=760');
      } catch (error) {
        opened = null;
      }
      if (opened && !opened.closed) {
        toast('已在新窗口打开第 ' + (pageIndex + 1) + ' 页');
        return { ok: true, url: url, mode: 'window' };
      }
      // DSH 桌面版会把 window.open 交给系统浏览器并 deny，此时退回画中画窗口
      var pip = window.documentPictureInPicture;
      if (pip && typeof pip.requestWindow === 'function') {
        try {
          var pipWindow = await pip.requestWindow({ width: 1100, height: 760 });
          var frame = pipWindow.document.createElement('iframe');
          frame.setAttribute('src', url);
          frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:#0b0b0d';
          pipWindow.document.body.style.margin = '0';
          pipWindow.document.body.style.background = '#0b0b0d';
          pipWindow.document.body.appendChild(frame);
          toast('已用画中画窗口打开第 ' + (pageIndex + 1) + ' 页（桌面版开不了系统级新窗口）');
          return { ok: true, url: url, mode: 'pip' };
        } catch (error) {
          /* 落到下面复制链接 */
        }
      }
      try {
        if (navigator.clipboard) navigator.clipboard.writeText(url);
      } catch (error) {
        /* ignore */
      }
      toast('这个环境开不了新窗口，链接已复制到剪贴板：' + url);
      return { ok: true, url: url, mode: 'clipboard' };
    }

    if (action === 'page_goto') {
      var target = ui.page;
      if (payload && typeof payload.delta === 'number') target = ui.page + payload.delta;
      else if (payload && typeof payload.index === 'number') target = payload.index;
      gotoPage(target);
      return { ok: true, page: ui.page, pageCount: pageCount() };
    }

    if (action === 'film') {
      var filmOp = (payload && payload.op) || 'start';
      if (filmOp === 'stop') return filmStop('已停止放映');
      if (filmOp === 'state') return { ok: true, film: { on: Boolean(filmBase().on) } };
      // 只认 start/play，别的一律拒绝：页面里拼错 op 不该意外启动整片
      if (filmOp !== 'start' && filmOp !== 'play') {
        return { ok: false, error: '未知的放映指令：' + filmOp, code: 'grid-ui/bad-film-op' };
      }
      return filmStart(payload || {});
    }

    if (action === 'set_session') {
      var next = payload && payload.sessionId ? String(payload.sessionId) : undefined;
      ui.sessionOverride = next || undefined;
      return { ok: true, sessionId: ui.sessionOverride || currentSessionId() || null };
    }

    if (action === 'get_state') {
      // 本地即可回答，省一次 Host 往返；Host 的状态仍在轮询里持续更新
      return { ok: true, state: stateFor(null) };
    }

    // AI 输出监看：iframe 里的 dsh.getFeed() 走这条本地分支，
    // 直接打 Host 的 /feed（增量），不经过 /action，避免和动作队列互相阻塞
    if (action === 'get_feed') {
      var since = payload && typeof payload.since === 'number' ? payload.since : 0;
      var feedSid = (payload && payload.sessionId) || currentSessionId() || '';
      var feedUrl = BASE + '/feed?since=' + encodeURIComponent(String(since));
      if (feedSid) feedUrl += '&sessionId=' + encodeURIComponent(feedSid);
      var feedResponse = await fetch(feedUrl);
      var feedRaw = await feedResponse.text();
      var feedJson;
      try {
        feedJson = JSON.parse(feedRaw);
      } catch (error) {
        throw new Error('读取监看流失败：Host 返回了非 JSON 响应（HTTP ' + feedResponse.status + '）');
      }
      return feedJson;
    }

    // 网络请求代理：iframe 里的 dsh.http() 走这条本地分支 —— 页面自己在沙箱里
    // fetch 外部 API 会被 CORS + CSP 挡住，交给 Host 用 Node 代发最省事。
    if (action === 'http_fetch') {
      var fetchHttp = await fetch(BASE + '/fetch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {})
      });
      var fetchHttpRaw = await fetchHttp.text();
      var fetchHttpJson;
      try {
        fetchHttpJson = JSON.parse(fetchHttpRaw);
      } catch (error) {
        throw new Error('网络请求失败：Host 返回了非 JSON 响应（HTTP ' + fetchHttp.status + '）');
      }
      if (!fetchHttp.ok || (fetchHttpJson && fetchHttpJson.ok === false)) {
        throw new Error((fetchHttpJson && fetchHttpJson.error) || '网络请求失败');
      }
      return fetchHttpJson;
    }

    if (action === 'open_panel' && local) {
      await openPanel(String((payload && payload.windowId) || ''), false);
      return { ok: true, openPanel: ui.panel ? { id: ui.panel.id } : null };
    }

    if (action === 'close_panel' && local) {
      closePanel(false);
      return { ok: true };
    }

    try {
      var response = await fetch(BASE + '/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: currentSessionId(),
          action: action,
          payload: payload || {},
          // 安全审批用：最近一次真实点击的时间，Host 据此判断「自动检测」档放不放行
          gestureAt: ui.lastGestureAt || 0
        })
      });
      var raw = await response.text();
      var result;
      try {
        result = JSON.parse(raw);
      } catch (error) {
        throw new Error('Host 返回了非 JSON 响应（HTTP ' + response.status + '）');
      }
      if (result && result.catalog) {
        ui.catalog = result.catalog;
        ui.catalogAt = Date.now();
      }
      if (result && result.state) ui.serverState = result.state;
      if (result && result.ok === false) {
        // 安全审批拦下的请求：不是错误，是「等人点一下」。把卡片弹出来，别刷 toast。
        if (result.code === 'grid-ui/needs-approval' && result.approval) {
          ui.pendingApproval = result.approval;
          syncApproval();
          var waiting = new Error(result.error || '等待你在画布上确认');
          waiting.code = result.code;
          waiting.pending = true;
          throw waiting;
        }
        ui.lastError = result.error || '操作失败：' + action;
        ui.lastAction = { action: action, ok: false, at: Date.now() };
        toast(ui.lastError);
        // Host 已经明确说「没做成」：必须让调用方的 Promise 失败，
        // 否则页面会把空结果当成成功（例如把 0 字节截图当附件发出去）。
        var denied = new Error(ui.lastError);
        denied.code = result.code;
        throw denied;
      } else {
        ui.lastError = null;
        ui.lastAction = { action: action, ok: true, at: Date.now() };
      }
      // 页操作会改变页列表：顺手应用一下，避免等到下一轮轮询
      if (result && result.state && Array.isArray(result.state.pages)) {
        applyPages(result.state.pages);
      }
      broadcast();
      return result;
    } catch (error) {
      // Host 明确拒绝的情况已经提示过（toast + lastError），原样往上抛，
      // 别再套一层「通信失败」，否则页面看到的原因会被带偏。
      if (error && error.code) throw error;
      ui.lastError = '与 DSH 主进程通信失败：' + error;
      ui.lastAction = { action: action, ok: false, at: Date.now() };
      toast(ui.lastError);
      throw error;
    }
  }

  /** 把动作结果回给发起的 iframe（bridge 的 request() 靠这个 resolve） */
  function replyResult(runtime, requestId, result, error) {
    if (!requestId || !runtime || !runtime.iframe) return;
    try {
      var frame = runtime.iframe.contentWindow;
      if (!frame) return;
      frame.postMessage(
        error
          ? { type: 'dsh-result', requestId: requestId, error: error }
          : { type: 'dsh-result', requestId: requestId, result: result },
        '*'
      );
    } catch (e) {
      /* iframe 可能已被销毁 */
    }
  }

  function onWindowMessage(event) {
    var data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'dsh-force-exit') {
      forceExit();
      return;
    }

    // 窗口里的页面转发过来的「用户刚在这里点过」信号（安全审批的自动检测档要用）。
    // 只认我们自己注入的 bridge 发来的、且只更新时间戳。
    if (data.type === 'dsh-gesture') {
      var gestureAt = Number(data.at);
      var gestureSource = null;
      ui.windows.forEach(function (runtime) {
        if (!gestureSource && runtime && runtime.iframe && runtime.iframe.contentWindow === event.source) {
          gestureSource = runtime;
        }
      });
      if (!gestureSource) return;
      if (Number.isFinite(gestureAt) && gestureAt > 0 && gestureAt <= Date.now() + 2000) {
        ui.lastGestureAt = gestureAt;
      }
      return;
    }

    if (data.type === 'dsh-ready') {
      markReady(findRuntimeBySource(event.source));
      return;
    }

    if (data.type !== 'dsh-action') return;
    var runtime = findRuntimeBySource(event.source);
    if (!runtime) return; // 非本插件 iframe 的消息一律忽略

    var action = String(data.action || '');
    var payload = data.payload || {};
    var requestId = data.requestId;

    postAction(action, payload, { local: true })
      .then(function (result) {
        adoptActionResult(result);
        replyResult(runtime, requestId, result, null);
      })
      .catch(function (error) {
        replyResult(runtime, requestId, null, error && error.message ? error.message : String(error));
      });
  }

  /**
   * 动作结果里若带回了新状态（Host 的多数 action 都会带 `state`），
   * 立即采纳，免得页面里点了「新建页」要等下一轮轮询才看到变化。
   */
  function adoptActionResult(result) {
    if (!result || typeof result !== 'object') return;
    var changed = false;
    if (Array.isArray(result.pages)) {
      applyPages(result.pages);
      changed = true;
    }
    if (result.state && typeof result.state === 'object') {
      ui.serverState = result.state;
      if (Array.isArray(result.state.pages)) applyPages(result.state.pages);
      changed = true;
    }
    if (changed && ui.serverState) broadcast();
  }

  // 需求 3.6 / 验收 7：全局快捷键，捕获阶段拦截，避免被浏览器刷新吃掉
  function onWindowKeydown(event) {
    if (event && event.ctrlKey && event.shiftKey && !event.altKey) {
      var key = String(event.key || '').toLowerCase();
      if (key === 'h') {
        event.preventDefault();
        toggleBallHidden();
        return;
      }
      if (key === 'm') {
        event.preventDefault();
        toggleImmersive();
        return;
      }
    }
    if (event.ctrlKey && event.shiftKey && (event.key === 'R' || event.key === 'r')) {
      event.preventDefault();
      event.stopPropagation();
      forceExit('已通过 Ctrl+Shift+R 强制切回 DSH 原版界面');
      return;
    }
    if (event.key === 'Escape' && ui.panel) {
      closePanel(true);
    }
  }

  window.addEventListener('message', onWindowMessage);
  window.addEventListener('keydown', onWindowKeydown, true);

  // 记录最近一次真实鼠标按下：安全审批的「自动检测」档据此判断「用户刚才是不是在动手」。
  // 捕获阶段、passive，不影响任何页面交互；isTrusted 为假说明是脚本合成的事件，不算数。
  window.addEventListener(
    'pointerdown',
    function (event) {
      if (!event || event.isTrusted !== true) return;
      ui.lastGestureAt = Date.now();
    },
    { capture: true, passive: true }
  );

  // ==========================================================================
  // 启动
  // ==========================================================================

  // ==========================================================================
  // 自检横幅：只在启动的几秒内出现，用来确认 overlay 到底有没有在页面里跑
  // （v0.7.8 加入；找不到悬浮球时它能直接告诉你注入状态与失败原因）
  // ==========================================================================

  function diag(text, isError, ttl) {
    try {
      var node = document.getElementById('dshgu-diag');
      if (!node) {
        node = document.createElement('div');
        node.id = 'dshgu-diag';
        node.style.cssText =
          'position:fixed;left:12px;top:12px;z-index:2147483001;max-width:70vw;' +
          'padding:10px 14px;border-radius:10px;font:12px/1.5 ui-monospace,Consolas,monospace;' +
          'white-space:pre-wrap;word-break:break-word;pointer-events:none;' +
          'box-shadow:0 8px 24px rgba(0,0,0,.28);transition:opacity .4s ease';
        document.documentElement.appendChild(node);
      }
      node.style.background = isError ? '#b3261e' : '#111113';
      node.style.color = isError ? '#fff' : '#e8e8ea';
      node.style.opacity = '1';
      node.textContent = 'dsh-grid-ui · ' + text;
      if (node.__timer) window.clearTimeout(node.__timer);
      node.__timer = window.setTimeout(function () {
        node.style.opacity = '0';
        window.setTimeout(function () {
          if (node.parentNode) node.remove();
        }, 500);
      }, ttl || 3000);
    } catch (error) {
      /* 自检本身失败不影响主流程 */
    }
  }

  /** 兜底：3 秒后如果球跑出视口（位置数据错乱 / 缩放变化），拽回左下角 */
  function ensureBallVisible() {
    try {
      if (!ballEl || !ballEl.isConnected) return;
      // 贴边收起时球本来就在屏幕外，不能把“不可见”当成跑丢了
      if (ballHiddenEdge || ballPinnedEdge) return;
      var rect = ballEl.getBoundingClientRect();
      var out =
        rect.width === 0 ||
        rect.height === 0 ||
        rect.right < 8 ||
        rect.bottom < 8 ||
        rect.left > window.innerWidth - 8 ||
        rect.top > window.innerHeight - 8;
      if (!out) return;
      placeBall(BALL_MARGIN, Math.max(BALL_MARGIN, window.innerHeight - 120));
    } catch (error) {
      /* ignore */
    }
  }

  async function boot() {
    diag('overlay 已注入 · 视口 ' + window.innerWidth + '×' + window.innerHeight + ' · DPR ' + (window.devicePixelRatio || 1), false, 12000);
    try {
      await bootInner();
    } catch (error) {
      diag('初始化失败：' + (error && error.stack ? error.stack : String(error)), true, 20000);
      console.error('[dsh-grid-ui] 初始化失败', error);
    }
  }

  async function bootInner() {
    var ok = await loadAssets(0);
    if (!ok) return;
    injectCss();
    buildDom();
    // 恢复上次的模式；但首次进入时 DSH 原版界面必须可见
    rootEl.classList.toggle('dshgu-custom', ui.custom);
    document.body.classList.toggle('dshgu-custom-mode', ui.custom);
    await pollNow();
    applyPageFromUrl();
    void refreshCatalog();
    pollTimer = window.setInterval(pollNow, POLL_INTERVAL_MS);

    // 登记当前实例：插件热重载后新实例会先调用这里的 teardown 拆掉旧实例
    window.__DSH_GRID_UI__ = {
      base: BASE,
      teardown: function () {
        if (pollTimer) window.clearInterval(pollTimer);
        pollTimer = 0;
        window.removeEventListener('message', onWindowMessage);
        window.removeEventListener('keydown', onWindowKeydown, true);
        if (rootEl && rootEl.parentNode) rootEl.remove();
        try {
          document.body.classList.remove('dshgu-custom-mode');
        } catch (error) {
          /* ignore */
        }
        var style = document.getElementById('dshgu-style');
        if (style) style.remove();
        rootEl = null;
        gridEl = null;
        windowsEl = null;
        panelEl = null;
        ballEl = null;
        ballCountEl = null;
        ballPageEl = null;
        ui.windows.clear();
        ui.panel = null;
        window.__DSH_GRID_UI__ = undefined;
      }
    };

    window.setTimeout(ensureBallVisible, 3000);
    var rect = ballEl ? ballEl.getBoundingClientRect() : null;
    diag(
      '已就绪 · 窗口 ' + ui.windows.size + ' 个 · 共 ' + pageCountSafe() + ' 页 · 球在 ' +
        (rect ? Math.round(rect.left) + ',' + Math.round(rect.top) : '未创建'),
      false,
      12000
    );
  }

  /**
   * ?dshgu_page=N：让同一个 DSH 页面可以按「指定画布页」打开。
   * 配合浏览器多开或多显示器，就能同时看几块不同的画布。
   */
  function applyPageFromUrl() {
    try {
      var params = new URLSearchParams(window.location.search || '');
      var raw = params.get('dshgu_page');
      if (raw === null) return;
      var index = parseInt(raw, 10);
      if (!isFinite(index)) return;
      var total = pageCountSafe();
      index = Math.max(0, Math.min(total - 1, index - 1));
      if (index === ui.page) return;
      gotoPage(index, true);
      ui.custom = true;
      if (rootEl) rootEl.classList.add('dshgu-custom');
      if (document.body) document.body.classList.add('dshgu-custom-mode');
      toast('已按链接参数打开第 ' + (index + 1) + ' 页');
    } catch (error) {
      /* ignore */
    }
  }

  /** 页数：拿不到就返回 1，只用于自检文案 */
  function pageCountSafe() {
    try {
      return pageCount();
    } catch (error) {
      return 1;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    void boot();
  }
})();
