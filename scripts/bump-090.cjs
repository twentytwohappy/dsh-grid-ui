#!/usr/bin/env node
/**
 * 把版本号统一改成 0.9.0（package.json / client/bridge.js / README 首部）。
 * 用脚本改是为了避免 PowerShell 处理中文与引号时把文件写坏（踩过坑）。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const VERSION = '0.9.0';

function patch(rel, pairs) {
  const file = path.join(ROOT, rel);
  let text = fs.readFileSync(file, 'utf8');
  let hits = 0;
  for (const [from, to] of pairs) {
    if (text.includes(from)) {
      text = text.split(from).join(to);
      hits += 1;
    }
  }
  fs.writeFileSync(file, text, 'utf8');
  console.log(`${rel}: ${hits} 处`);
}

patch('package.json', [['"version": "0.8.4"', `"version": "${VERSION}"`]]);
patch('client/bridge.js', [["version: '0.8.4'", `version: '${VERSION}'`]]);
patch('README.md', [['- 当前版本：**0.8.3**', `- 当前版本：**${VERSION}**`]]);
