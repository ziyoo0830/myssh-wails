/**
 * 检查 TerminalSession 里 this.xxx() 调用但没定义的方法。
 *
 * "this is not a function" 通常就是这种情况：
 * 删 agent 代码时删掉了方法定义，但调用点还在。
 */
import fs from 'node:fs';

const FILE = 'frontend/src/lib/terminal.js';
const src = fs.readFileSync(FILE, 'utf8');
const lines = src.split('\n');

// 找 class TerminalSession 的范围
const startIdx = lines.findIndex((l) => l.includes('export class TerminalSession'));
if (startIdx < 0) {
  console.log('找不到 class TerminalSession');
  process.exit(1);
}
// 下一个顶格 class 或文件结束
let endIdx = lines.length;
for (let i = startIdx + 1; i < lines.length; i++) {
  if (/^export (class|function|const) /.test(lines[i]) || /^class /.test(lines[i])) {
    endIdx = i;
    break;
  }
}

const body = lines.slice(startIdx, endIdx);
const defined = new Set();
// 方法定义（缩进 2 空格）
for (const l of body) {
  const m = l.match(/^  (?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/);
  if (m) defined.add(m[1]);
  const g = l.match(/^  (?:get|set)\s+([A-Za-z_$][\w$]*)\s*\(/);
  if (g) defined.add(g[1]);
}

// 构造函数里赋值的属性（this.xxx = ...）也算存在
const assigned = new Set();
for (const l of body) {
  for (const m of l.matchAll(/this\.([A-Za-z_$][\w$]*)\s*=/g)) assigned.add(m[1]);
}

// 找 this.xxx( 的调用
const called = new Map();
body.forEach((l, i) => {
  // 排除 this.xxx = ... 和 this.xxx. 这类
  for (const m of l.matchAll(/this\.([A-Za-z_$][\w$]*)\s*\(/g)) {
    const n = m[1];
    if (!called.has(n)) called.set(n, []);
    called.get(n).push(startIdx + i + 1);
  }
});

const missing = [];
for (const [n, locs] of called) {
  if (!defined.has(n) && !assigned.has(n)) missing.push({ n, locs });
}

console.log(`TerminalSession 定义了 ${defined.size} 个方法，${assigned.size} 个属性\n`);

if (missing.length === 0) {
  console.log('✓ 所有 this.xxx() 调用都有定义或赋值');
} else {
  console.log(`✗ ${missing.length} 个 this.xxx() 既没定义也没赋值：\n`);
  for (const m of missing) {
    console.log(`  this.${m.n}()   调用位置: 行 ${m.locs.join(', ')}`);
  }
}

// 另外检查全文件里对 session.xxx() 的外部调用
const extMissing = [];
for (const file of ['frontend/src/components/TerminalPane.jsx', 'frontend/src/lib/shortcuts.js']) {
  const s = fs.readFileSync(file, 'utf8');
  for (const m of s.matchAll(/session\.([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!defined.has(m[1])) extMissing.push({ file, name: m[1] });
  }
}
if (extMissing.length) {
  console.log('\n外部调用了 TerminalSession 没有的方法：');
  for (const e of extMissing) console.log(`  ${e.file}  →  session.${e.name}()`);
}

process.exit(missing.length || extMissing.length ? 1 : 0);
