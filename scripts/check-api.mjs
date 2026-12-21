/**
 * 扫描前端用到的所有 API 路由，和 wails-bridge.js 里映射的对比。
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

const files = walk(SRC);
const routes = new Set();

for (const f of files) {
  const c = fs.readFileSync(f, 'utf8');
  // 匹配 fetch('/api/...') 或 fetch(`/api/...`)
  const re = /fetch\(\s*[`'"]([^`'"]*\/api\/[^`'"]*)[`'"]/g;
  for (const m of c.matchAll(re)) {
    // 把 ${...} 替换成 :param
    routes.add(m[1].replace(/\$\{[^}]*\}/g, ':param'));
  }
}

console.log('前端用到的 API 路由:');
for (const r of [...routes].sort()) {
  console.log('  ' + r);
}

// 读 bridge 里定义的
const bridge = fs.readFileSync(path.join(SRC, 'lib', 'wails-bridge.js'), 'utf8');
const defined = new Set();
const re2 = /'([A-Z]+ \/api\/[^']+)'/g;
for (const m of bridge.matchAll(re2)) {
  defined.add(m[1]);
}

console.log('\nbridge 已映射:');
for (const d of [...defined].sort()) {
  console.log('  ' + d);
}

console.log('\n未映射的路由（需要补）:');
let missing = 0;
for (const r of [...routes].sort()) {
  const norm = r.replace(/:param/g, ':param');
  const found = [...defined].some((d) => {
    const dpath = d.split(' ')[1];
    // 简单比较：路径段数相同
    return dpath === norm;
  });
  if (!found) {
    console.log('  ' + r);
    missing++;
  }
}
if (missing === 0) console.log('  （无）');
