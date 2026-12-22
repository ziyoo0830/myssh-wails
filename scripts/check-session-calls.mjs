/**
 * 全局扫描：找出所有 xxx.method() 形式的调用，其中 method 可能已不存在。
 *
 * 重点检查 TerminalSession 被外部调用的方法，以及 store 导出的函数。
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

// 1. TerminalSession 的方法集
const termSrc = fs.readFileSync(path.join(SRC, 'lib', 'terminal.js'), 'utf8');
const termDefined = new Set();
for (const m of termSrc.matchAll(/^\s{2}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/gm)) termDefined.add(m[1]);
for (const m of termSrc.matchAll(/^\s{2}(?:get|set)\s+([A-Za-z_$][\w$]*)\s*\(/gm)) termDefined.add(m[1]);
for (const m of termSrc.matchAll(/this\.([A-Za-z_$][\w$]*)\s*=/g)) termDefined.add(m[1]);
console.log(`TerminalSession: ${termDefined.size} 个成员\n`);

// 2. store 的导出
const storeSrc = fs.readFileSync(path.join(SRC, 'store.js'), 'utf8');
const storeExported = new Set();
for (const m of storeSrc.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) storeExported.add(m[1]);
for (const m of storeSrc.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) storeExported.add(m[1]);
console.log(`store.js: ${storeExported.size} 个导出\n`);

// 3. 扫所有文件，找 session.xxx( 的调用
const issues = [];
for (const file of walk(SRC)) {
  if (file.endsWith('terminal.js')) continue;
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/\b(?:session|term|sess)\.([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!termDefined.has(m[1])) {
      const line = src.slice(0, m.index).split('\n').length;
      issues.push({ file: path.relative(SRC, file), line, name: m[1], kind: 'TerminalSession' });
    }
  }
}

// 4. 检查 store 导入的每个名字是否真的被用（反查：用到的但没导入的）
// 这个比较难静态判断，跳过

if (issues.length === 0) {
  console.log('✓ 没有发现调用了不存在的 session 方法');
} else {
  console.log(`✗ ${issues.length} 处调用了不存在的 session 方法：\n`);
  for (const i of issues) {
    console.log(`  ${i.file}:${i.line}  →  ${i.name}()`);
  }
}
process.exit(issues.length ? 1 : 0);
