/**
 * 导出「教程画布」预设：把三页新手引导写成一个可直接替换的存储文件。
 *
 * 用法：
 *   node scripts/export-tutorial-preset.mjs           # 只写 presets/tutorial-canvas.json
 *   node scripts/export-tutorial-preset.mjs --install # 同时写进 ~/.dsh/storages/dsh_grid_ui.json
 *
 * 存储文件格式 = DSH 存储领域的 envelope：{ unit, global, tables:{ windows, pages, settings } }
 */
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GUIDE_PAGES } from '../host/guides.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'presets', 'tutorial-canvas.json');
const LIVE = join(homedir(), '.dsh', 'storages', 'dsh_grid_ui.json');

const existing = existsSync(LIVE) ? JSON.parse(readFileSync(LIVE, 'utf8')) : null;
const now = new Date().toISOString();

const windows = {};
GUIDE_PAGES.forEach((guide, index) => {
  windows['guide_' + index] = {
    x1: 6,
    y1: 5,
    x2: 194,
    y2: 195,
    html: guide.html,
    title: guide.name,
    rev: 1,
    updatedAt: now,
    kind: 'window',
    page: index,
    text: '',
    targetId: '',
    url: ''
  };
});

const preset = {
  unit: (existing && existing.unit) || 'dsh_grid_ui',
  global: null,
  tables: {
    windows,
    pages: { order: { names: GUIDE_PAGES.map((guide) => guide.name), updatedAt: now } },
    settings:
      (existing && existing.tables && existing.tables.settings) || {
        plugin: { securityMode: 'off', updatedAt: now }
      }
  }
};

mkdirSync(join(ROOT, 'presets'), { recursive: true });
writeFileSync(OUT, JSON.stringify(preset, null, 2) + '\n', 'utf8');
console.log('写入', OUT, BYTES(preset), 'bytes');

if (process.argv.includes('--install')) {
  writeFileSync(LIVE, JSON.stringify(preset, null, 2) + '\n', 'utf8');
  console.log('已安装到', LIVE, '（重启 DSH 后生效）');
}

function BYTES(value) {
  return Buffer.byteLength(JSON.stringify(value, null, 2) + '\n', 'utf8');
}
