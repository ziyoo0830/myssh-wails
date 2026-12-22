/**
 * 检查所有文件从 store.js 导入的名字是否真的存在。
 *
 * 删 agent 代码时删掉了不少 store 导出，如果还有文件 import 它们，
 * 打包能过（esbuild 不检查具名导出），但运行时是 undefined，
 * 调用时抛 TypeError —— 表现就是"点会话报初始化终端失败"。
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

const storeSrc = fs.readFileSync(path.join(SRC, 'store.js'), 'utf8');
const exported = new Set();
for (const m of storeSrc.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) exported.add(m[1]);
for (const m of storeSrc.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) exported.add(m[1]);
for (const m of storeSrc.matchAll(/export\s*\{([^}]+)\}/g)) {
  for (const part of m[1].split(',')) {
    const n = part.trim().split(/\s+as\s+/).pop().trim();
    if (n) exported.add(n);
  }
}

console.log(`store.js 导出 ${exported.size} 个符号\n`);

/*
 * 只匹配花括号内不含 '}' 的 import，避免跨行吞掉前一个 import。
 * store.js 的导入列表里不会有嵌套花括号。
 */
const importRe = /import\s*\{([^}]*)\}\s*from\s*['"][^'"]*store\.js['"]/g;
const bad = [];

for (const file of walk(SRC)) {
  if (file.endsWith('store.js')) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(importRe)) {
    const names = m[1]
      .split(',')
      .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
      .filter(Boolean);
    for (const n of names) {
      if (!exported.has(n)) bad.push({ file: path.relative(SRC, file), name: n });
    }
  }
}

if (bad.length === 0) {
  console.log('✓ 所有 store 导入都存在');
  process.exit(0);
}

console.log(`✗ ${bad.length} 个导入的符号在 store.js 里不存在：\n`);
for (const b of bad) console.log(`  ${b.file}  →  ${b.name}`);
process.exit(1);
