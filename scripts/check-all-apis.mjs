/**
 * 全面检查前端与后端、store 之间的接口一致性。
 *
 * 三个层面：
 *   1. 前端调用的 app().Xxx() 后端是否导出
 *   2. 前端从 store.js import 的名字是否存在
 *   3. TerminalSession 上被外部调用的方法是否存在
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = 'frontend/src';
const ROOT = '.';

function walk(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    const s = fs.statSync(p);
    if (s.isDirectory()) out.push(...walk(p));
    else if (/\.(js|jsx)$/.test(f)) out.push(p);
  }
  return out;
}

let fail = 0;

/* ---------- 1. 后端方法 ---------- */
const goFiles = fs
  .readdirSync(ROOT)
  .filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
  .map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8'))
  .join('\n');
const goExported = new Set();
for (const m of goFiles.matchAll(/func \(a \*App\) ([A-Z]\w+)\(/g)) goExported.add(m[1]);

const frontendFiles = walk(SRC);
const appCalls = new Set();
for (const file of frontendFiles) {
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/\bapp\(\)\.([A-Z]\w+)\(|\bapp\.([A-Z]\w+)\(/g)) {
    appCalls.add(m[1] || m[2]);
  }
}

const missingApp = [...appCalls].filter((n) => !goExported.has(n));
console.log(`[1] 后端方法：前端调用 ${appCalls.size} 个，后端导出 ${goExported.size} 个`);
if (missingApp.length) {
  console.log(`    ✗ 缺失: ${missingApp.join(', ')}`);
  fail++;
} else {
  console.log('    ✓ 全部存在');
}

/* ---------- 2. store 导出 ---------- */
const storeSrc = fs.readFileSync(path.join(SRC, 'store.js'), 'utf8');
const storeExported = new Set();
for (const m of storeSrc.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) storeExported.add(m[1]);
for (const m of storeSrc.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) storeExported.add(m[1]);

const importRe = /import\s*\{([^}]*)\}\s*from\s*['"][^'"]*store\.js['"]/g;
const missingStore = [];
for (const file of frontendFiles) {
  if (file.endsWith('store.js')) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(importRe)) {
    const names = m[1]
      .split(',')
      .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
      .filter(Boolean);
    for (const n of names) {
      if (!storeExported.has(n)) missingStore.push(`${path.relative(SRC, file)}: ${n}`);
    }
  }
}
console.log(`\n[2] store 导出：${storeExported.size} 个`);
if (missingStore.length) {
  console.log(`    ✗ 缺失 ${missingStore.length} 处:`);
  for (const s of missingStore) console.log(`      ${s}`);
  fail++;
} else {
  console.log('    ✓ 所有导入都存在');
}

/* ---------- 3. TerminalSession 方法 ---------- */
const termSrc = fs.readFileSync(path.join(SRC, 'lib', 'terminal.js'), 'utf8');
const termMembers = new Set();
for (const m of termSrc.matchAll(/^\s{2}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/gm)) termMembers.add(m[1]);
for (const m of termSrc.matchAll(/this\.([A-Za-z_$][\w$]*)\s*=/g)) termMembers.add(m[1]);

const missingSession = [];
for (const file of frontendFiles) {
  if (file.endsWith('terminal.js')) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/\bsession\.([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!termMembers.has(m[1])) missingSession.push(`${path.relative(SRC, file)}: session.${m[1]}()`);
  }
}
console.log(`\n[3] TerminalSession 成员：${termMembers.size} 个`);
if (missingSession.length) {
  console.log(`    ✗ 缺失 ${missingSession.length} 处:`);
  for (const s of missingSession) console.log(`      ${s}`);
  fail++;
} else {
  console.log('    ✓ 外部调用的方法都存在');
}

console.log(`\n${fail === 0 ? '✓ 接口全部一致' : `✗ 发现 ${fail} 类问题`}`);
process.exit(fail ? 1 : 0);
