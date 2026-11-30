/**
 * GET /dsh-grid-ui/hid 的轮询脚本（诊断用）。
 *
 * 用法：node probe-hid.mjs <port> [seconds]
 * 需要的 cookie 与 DSH 页面一致：dsh-auth-<sha256(authority)> = v1.<payload>.<hmac>
 * 证书 secret 从 ~/.dsh/.credentials.yaml 里的 client-connection/browser-session 读。
 */
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const port = process.argv[2] || '50248';
const seconds = Number(process.argv[3] || 45);
const authority = `127.0.0.1:${port}`;

const yaml = readFileSync(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8');
const match = /secret:\s*([A-Za-z0-9_\-+/=]+)/.exec(yaml);
if (!match) throw new Error('读不到 browser-session secret');

const secret = match[1].trim();
const b64url = (buffer) => Buffer.from(buffer).toString('base64url');
const name = 'dsh-auth-' + createHash('sha256').update(authority).digest('base64url');
const now = Date.now();
const body = b64url(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt: now + 3600_000 }));
const sig = createHmac('sha256', secret).update(body).digest('base64url');
const cookie = `${name}=v1.${body}.${sig}`;

const end = Date.now() + seconds * 1000;
let lastKey = '';
while (Date.now() < end) {
  try {
    const res = await fetch(`http://${authority}/dsh-grid-ui/hid`, {
      headers: { cookie, accept: 'application/json' }
    });
    const text = await res.text();
    if (!res.ok) {
      console.log(`HTTP ${res.status} ${text.slice(0, 120)}`);
    } else {
      const payload = JSON.parse(text);
      const hid = payload.hid || {};
      const key = JSON.stringify([hid.status, hid.reason, (hid.devices || []).map((d) => d.clicks), hid.lastClick && hid.lastClick.at]);
      if (key !== lastKey) {
        lastKey = key;
        const devices = (hid.devices || []).map((d) => `${d.label}(x${d.clicks})`).join(' ') || '—';
        const last = hid.lastClick ? `${hid.lastClick.label} injected=${hid.lastClick.injected} ago=${hid.lastClick.agoMs}ms` : '—';
        console.log(`[${new Date().toLocaleTimeString()}] status=${hid.status} (${hid.reason || '-'}) devices=[${devices}] last=${last}`);
      }
    }
  } catch (error) {
    console.log('ERR', error instanceof Error ? error.message : String(error));
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
console.log('--- 取样结束 ---');
