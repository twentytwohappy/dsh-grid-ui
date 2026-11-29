/**
 * 鼠标设备监听（Windows）：把「是哪只鼠标点的、是不是脚本注入的」从浏览器外面拿到。
 *
 * 为什么要有它：页面 JS 与桥接同处一个 JS realm，`isTrusted` 能挡住 `dispatchEvent`，
 * 但挡不住页面直接 `postMessage` 伪造手势。真要在硬件层把关，就得有个浏览器以外的
 * 观察者 —— 那就是这里的小助手（host/hidwatch.cs，用系统自带 csc 编译，不依赖 SDK）。
 *
 * 运行方式：Host 启动时 spawn 助手进程，逐行读它的 stdout：
 *   READY\traw=1\thook=1
 *   DEV\t\\?\HID#VID_046D&PID_C534...#{...}\t0
 *   CLICK\t\\?\HID#VID_046D&PID_C534...#{...}\t0
 *
 * 助手不可用（非 Windows / 没有 csc / 起不来）时整体降级为 `status: 'unavailable'`，
 * 调用方必须容忍它永远没有数据。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(HERE, 'hidwatch.cs');
const MAX_RECENT = 40;
const RESTART_DELAY_MS = 3000;

/** csc.exe 候选路径（.NET Framework 自带，不需要 SDK） */
const CSC_CANDIDATES = [
  join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
];

/** 找可用的 csc.exe，没有就返回 null */
export function findCsc() {
  for (const candidate of CSC_CANDIDATES) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* 忽略 */
    }
  }
  return null;
}

/** 助手 exe 的落盘位置（用户缓存目录，跟插件数据放一起） */
export function helperPath() {
  const dir = join(homedir(), '.dsh', 'cache', 'dsh-grid-ui');
  mkdirSync(dir, { recursive: true });
  return join(dir, 'hidwatch.exe');
}

/** 解析一行协议文本；不认识就返回 null */
export function parseLine(line) {
  const text = String(line || '').trim();
  if (!text) return null;
  const parts = text.split('\t');
  if (parts[0] === 'READY') {
    return { kind: 'ready', raw: parts[1] === 'raw=1', hook: parts[2] === 'hook=1' };
  }
  if (parts[0] === 'DEV' && parts[1]) return { kind: 'device', id: parts[1] };
  if (parts[0] === 'CLICK' && parts[1]) return { kind: 'click', id: parts[1], injected: parts[2] === '1' };
  if (parts[0] === 'BYE') return { kind: 'bye' };
  return null;
}

/** 设备路径 → 短标签：VID_046D&PID_C534 → "046D:C534"，再退化为最后一节 */
export function shortDeviceId(path) {
  const text = String(path || '');
  const vid = /VID_([0-9A-Fa-f]{4})/.exec(text);
  const pid = /PID_([0-9A-Fa-f]{4})/.exec(text);
  if (vid && pid) return `${vid[1].toUpperCase()}:${pid[1].toUpperCase()}`;
  const parts = text.split('#').filter(Boolean);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (/[A-Za-z]/.test(part)) return part.slice(0, 24);
  }
  const tail = parts.pop();
  return tail ? tail.slice(0, 24) : text.slice(0, 24);
}

export class HidWatch {
  /**
   * @param {object} [options]
   * @param {(line: string) => void} [options.log] 调试日志出口
   */
  constructor(options = {}) {
    this.log = options.log || (() => {});
    /** @type {'idle'|'starting'|'running'|'unavailable'|'stopped'} */
    this.status = 'idle';
    this.reason = '';
    this.child = null;
    this.restarts = 0;
    /** @type {Map<string, { id: string, label: string, clicks: number, lastAt: number }>} */
    this.devices = new Map();
    /** @type {{ id: string, label: string, injected: boolean, at: number } | null} */
    this.lastClick = null;
    /** @type {{ kind: string, at: number, text: string }[]} */
    this.recent = [];
    this.startedAt = 0;
    this.stopRequested = false;
  }

  /** 编译（必要时）并启动助手；失败只记录原因，不抛 */
  start() {
    if (this.child || this.status === 'running') return this.status;
    if (process.platform !== 'win32') {
      this.status = 'unavailable';
      this.reason = '只有 Windows 才有 Raw Input';
      return this.status;
    }
    const csc = findCsc();
    if (!csc) {
      this.status = 'unavailable';
      this.reason = '找不到 csc.exe（.NET Framework 4.x）';
      return this.status;
    }

    const exe = helperPath();
    if (!this.#needsBuild(exe)) {
      return this.#spawn(exe);
    }

    this.status = 'starting';
    const result = spawnSync(csc, ['/nologo', `/out:${exe}`, SOURCE], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 60000
    });
    if (result.error || !existsSync(exe)) {
      this.status = 'unavailable';
      this.reason = `编译助手失败：${result.error ? result.error.message : (result.stderr || '').slice(0, 200)}`;
      return this.status;
    }
    return this.#spawn(exe);
  }

  #needsBuild(exe) {
    try {
      if (!existsSync(exe)) return true;
      return statSync(exe).mtimeMs < statSync(SOURCE).mtimeMs;
    } catch {
      return true;
    }
  }

  #spawn(exe) {
    try {
      const child = spawn(exe, ['--seconds', '0'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      this.status = 'starting';
      this.startedAt = Date.now();

      let buffer = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index >= 0) {
          this.#handleLine(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => this.log(`hidwatch stderr: ${String(chunk).slice(0, 200)}`));

      child.on('error', (error) => {
        this.status = 'unavailable';
        this.reason = `助手进程启动失败：${error.message}`;
        this.child = null;
      });
      child.on('exit', (code) => {
        this.child = null;
        if (this.stopRequested) {
          this.status = 'stopped';
          return;
        }
        if (this.restarts >= 3) {
          this.status = 'unavailable';
          this.reason = `助手退出（code ${String(code)}），已放弃重启`;
          return;
        }
        this.restarts += 1;
        this.reason = `助手退出（code ${String(code)}），准备重启`;
        setTimeout(() => {
          if (!this.stopRequested) this.start();
        }, RESTART_DELAY_MS).unref?.();
      });
      return this.status;
    } catch (error) {
      this.status = 'unavailable';
      this.reason = `spawn 失败：${error instanceof Error ? error.message : String(error)}`;
      return this.status;
    }
  }

  #handleLine(line) {
    this.recent.push({ kind: line.split('\t')[0], at: Date.now(), text: line });
    if (this.recent.length > MAX_RECENT) this.recent.shift();

    const event = parseLine(line);
    if (!event) return;
    if (event.kind === 'ready') {
      this.status = 'running';
      this.reason = `raw=${event.raw ? 'on' : 'off'} hook=${event.hook ? 'on' : 'off'}`;
      this.log(`鼠标助手就绪（${this.reason}）`);
      return;
    }
    if (event.kind === 'device') {
      if (!this.devices.has(event.id)) {
        this.devices.set(event.id, { id: event.id, label: shortDeviceId(event.id), clicks: 0, lastAt: 0 });
      }
      return;
    }
    if (event.kind === 'click') {
      const entry = this.devices.get(event.id) || { id: event.id, label: shortDeviceId(event.id), clicks: 0, lastAt: 0 };
      entry.clicks += 1;
      entry.lastAt = Date.now();
      this.devices.set(event.id, entry);
      this.lastClick = { id: event.id, label: entry.label, injected: event.injected, at: Date.now() };
    }
  }

  /** 最近 1 秒内是否有可信（非注入、且属于 trustedIds）的点击 */
  trustedClickWithin(windowMs, trustedIds) {
    const click = this.lastClick;
    if (!click || click.injected) return null;
    if (Date.now() - click.at > windowMs) return null;
    if (Array.isArray(trustedIds) && trustedIds.length > 0 && !trustedIds.includes(click.id)) return null;
    return click;
  }

  stop() {
    this.stopRequested = true;
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        /* 忽略 */
      }
    }
    this.status = 'stopped';
  }

  snapshot() {
    const now = Date.now();
    return {
      status: this.status,
      reason: this.reason,
      uptimeMs: this.startedAt ? now - this.startedAt : 0,
      devices: Array.from(this.devices.values()).map((entry) => ({
        id: entry.id,
        label: entry.label,
        clicks: entry.clicks,
        lastAgoMs: entry.lastAt ? now - entry.lastAt : null
      })),
      lastClick: this.lastClick
        ? { ...this.lastClick, agoMs: now - this.lastClick.at }
        : null,
      recent: this.recent.slice(-12)
    };
  }
}
