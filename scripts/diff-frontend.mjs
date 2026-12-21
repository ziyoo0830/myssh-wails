/**
 * 逐文件对比 Electron 版和 Wails 版的前端源码。
 *
 * 找出所有差异，确保 Wails 版与 Electron 版完全一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ELECTRON = 'D:/deepseek-harness/default-workspace/myssh/ui/src';
const WAILS = 'D:/deepseek-harness/default-workspace/myssh-wails/frontend/src';

/* 这些文件是 Wails 版独有的（桥接层），不需要和 Electron 对比 */
const WAILS_ONLY = new Set([
  'lib/wails-bridge.js',
  'lib/wails-socket.js',
]);

function walk(dir, base = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    const rel = base ? path.join(base, f) : f;
    if (fs.statSync(p).isDirectory()) out.push(...walk(p, rel));
    else out.push(rel);
  }
  return out;
}

function hash(p) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

const eFiles = new Set(walk(ELECTRON));
const wFiles = new Set(walk(WAILS));

const same = [];
const diff = [];
const onlyElectron = [];
const onlyWails = [];

for (const f of eFiles) {
  const ePath = path.join(ELECTRON, f);
  const wPath = path.join(WAILS, f);
  if (!wFiles.has(f)) {
    onlyElectron.push(f);
    continue;
  }
  if (hash(ePath) === hash(wPath)) same.push(f);
  else diff.push(f);
}

for (const f of wFiles) {
  if (!eFiles.has(f) && !WAILS_ONLY.has(f.replace(/\\/g, '/'))) {
    onlyWails.push(f);
  }
}

console.log('=== 前端源码对比 ===\n');
console.log(`相同: ${same.length} 个`);
console.log(`不同: ${diff.length} 个`);
console.log(`仅 Electron 有: ${onlyElectron.length} 个`);
console.log(`仅 Wails 有: ${onlyWails.length} 个\n`);

if (diff.length) {
  console.log('【内容不同的文件】');
  for (const f of diff) {
    console.log(`  ${f}`);
  }
  console.log();
}

if (onlyElectron.length) {
  console.log('【Wails 版缺失的文件】');
  for (const f of onlyElectron) {
    console.log(`  ✗ ${f}`);
  }
  console.log();
}

if (onlyWails.length) {
  console.log('【Wails 版多出的文件】');
  for (const f of onlyWails) {
    console.log(`  + ${f}`);
  }
  console.log();
}

if (diff.length === 0 && onlyElectron.length === 0) {
  console.log('✓ 前端源码完全一致');
}
