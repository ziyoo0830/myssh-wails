/**
 * 对比 Electron 版和 Wails 版的功能覆盖度。
 *
 * 检查目标里列的功能点是否都有对应实现。
 */
import fs from 'node:fs';
import path from 'node:path';

const ELECTRON = 'D:/deepseek-harness/default-workspace/myssh';
const WAILS = 'D:/deepseek-harness/default-workspace/myssh-wails';

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function listFiles(dir, ext) {
  if (!exists(dir)) return [];
  const out = [];
  function walk(d) {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      const s = fs.statSync(p);
      if (s.isDirectory()) walk(p);
      else if (!ext || p.endsWith(ext)) out.push(p);
    }
  }
  walk(dir);
  return out;
}

// 目标要求的功能点
const features = [
  { name: 'SSH 连接', go: 'internal/ssh/client.go', js: 'server/ssh.js' },
  { name: '多窗格', go: 'internal/ssh/pane.go', js: 'server/pane-manager.js' },
  { name: 'SFTP', go: 'internal/sftp/sftp.go', js: 'server/sftp.js' },
  { name: '会话管理', go: 'internal/store/sessions.go', js: 'server/store.js' },
  { name: '设置', go: 'internal/store/settings.go', js: 'server/store.js' },
  { name: 'agent 监控', go: 'internal/agent/state.go', js: 'server/agent-state.js' },
  { name: 'ZMODEM', go: 'frontend/src/lib/terminal.js', js: 'ui/src/lib/terminal.js' },
  { name: '主题', go: 'frontend/src/lib/themes.js', js: 'ui/src/lib/themes.js' },
  { name: '提示词', go: 'frontend/src/lib/prompts.js', js: 'ui/src/lib/prompts.js' },
  { name: '快捷键', go: 'frontend/src/lib/shortcuts.js', js: 'ui/src/lib/shortcuts.js' },
];

console.log('=== 功能覆盖对比 ===\n');
console.log('功能'.padEnd(16), 'Electron'.padEnd(12), 'Wails');
console.log('-'.repeat(50));

let missing = [];
for (const f of features) {
  const e = exists(path.join(ELECTRON, f.js));
  const w = exists(path.join(WAILS, f.go));
  console.log(
    f.name.padEnd(16),
    (e ? '✓ ' + f.js : '✗').padEnd(12),
    w ? '✓ ' + f.go : '✗ 缺失'
  );
  if (!w) missing.push(f.name);
}

console.log('\n=== 代码量对比 ===\n');

const eServer = listFiles(path.join(ELECTRON, 'server'), '.js');
const eUi = listFiles(path.join(ELECTRON, 'ui/src'));
const wInternal = listFiles(path.join(WAILS, 'internal'), '.go');
const wFrontend = listFiles(path.join(WAILS, 'frontend/src'));
const wApp = listFiles(WAILS, '.go').filter((f) => f.split(/[\\/]/).length === 2 + 2);

function totalLines(files) {
  let n = 0;
  for (const f of files) {
    try {
      n += fs.readFileSync(f, 'utf8').split('\n').length;
    } catch {}
  }
  return n;
}

console.log('Electron 后端:', eServer.length, '个文件,', totalLines(eServer), '行');
console.log('Electron 前端:', eUi.length, '个文件,', totalLines(eUi), '行');
console.log('Wails 后端:   ', wInternal.length, '个文件,', totalLines(wInternal), '行');
console.log('Wails 前端:   ', wFrontend.length, '个文件,', totalLines(wFrontend), '行');

console.log('\n=== 缺失功能 ===\n');
if (missing.length === 0) console.log('无');
else missing.forEach((m) => console.log('  ✗ ' + m));
