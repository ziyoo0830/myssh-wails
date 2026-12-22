/**
 * 扫描前端：找出"调用了但没定义"的方法。
 *
 * 删除 agent 代码时容易漏掉调用点，这类错误在运行时会抛异常，
 * 表现为"点连接直接失败"，但打包阶段发现不了。
 *
 * 做法：从 TerminalSession 类里提取所有方法名，
 * 再找 this.xxx( 的调用，报告没有对应定义的。
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = 'frontend/src';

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

// 1. 从 terminal.js 提取 TerminalSession 的所有方法
const terminalSrc = fs.readFileSync(path.join(SRC, 'lib', 'terminal.js'), 'utf8');
const defined = new Set();

// 类方法：  name(...) {   或   async name(...) {
const methodRe = /^\s{2}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm;
for (const m of terminalSrc.matchAll(methodRe)) {
  defined.add(m[1]);
}
// 类字段 / getter / setter
const fieldRe = /^\s{2}(?:get|set)\s+([A-Za-z_$][\w$]*)\s*\(/gm;
for (const m of terminalSrc.matchAll(fieldRe)) {
  defined.add(m[1]);
}

console.log(`TerminalSession 定义了 ${defined.size} 个方法\n`);

// 2. 找 this.xxx( 的调用
const calls = new Map(); // name -> [位置]
const callRe = /this\.([A-Za-z_$][\w$]*)\s*\(/g;
const lines = terminalSrc.split('\n');
lines.forEach((line, i) => {
  for (const m of line.matchAll(callRe)) {
    const name = m[1];
    if (!calls.has(name)) calls.set(name, []);
    calls.get(name).push(i + 1);
  }
});

// 3. 报告未定义的
const missing = [];
for (const [name, locs] of calls) {
  if (!defined.has(name)) missing.push({ name, locs });
}

if (missing.length === 0) {
  console.log('✓ 所有 this.xxx() 调用都有对应定义');
} else {
  console.log(`✗ 发现 ${missing.length} 个调用了但未定义的方法：\n`);
  for (const m of missing) {
    console.log(`  this.${m.name}()  ← 调用位置: 行 ${m.locs.join(', ')}`);
  }
}

// 4. 顺便检查其他文件里从 store 导入的函数是否都存在
console.log('\n=== 检查 store.js 导出 ===');
const storeSrc = fs.readFileSync(path.join(SRC, 'store.js'), 'utf8');
const storeExports = new Set();
for (const m of storeSrc.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) {
  storeExports.add(m[1]);
}
console.log(`store.js 导出 ${storeExports.size} 个函数`);

const badImports = [];
for (const file of walk(SRC)) {
  if (file.endsWith('store.js')) continue;
  const src = fs.readFileSync(file, 'utf8');
  const importRe = /import\s*\{([^}]+)\}\s*from\s*['"][^'"]*store\.js['"]/g;
  for (const m of src.matchAll(importRe)) {
    const names = m[1]
      .split(',')
      .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
      .filter(Boolean);
    for (const n of names) {
      if (!storeExports.has(n)) {
        badImports.push({ file: path.relative(SRC, file), name: n });
      }
    }
  }
}

if (badImports.length === 0) {
  console.log('✓ 所有 store 导入都存在');
} else {
  console.log(`\n✗ ${badImports.length} 个导入的函数在 store.js 里不存在：`);
  for (const b of badImports) {
    console.log(`  ${b.file}: ${b.name}`);
  }
}

process.exit(missing.length || badImports.length ? 1 : 0);
