/**
 * 检查前端是否还依赖 Electron 特有的 API。
 *
 * 这些在 Wails 里不存在，需要桥接或改掉。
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

const patterns = [
  { name: 'window.myssh（Electron preload）', re: /window\.myssh/ },
  { name: 'window.__mysshWindow', re: /window\.__mysshWindow/ },
  { name: 'window.electron', re: /window\.electron/ },
  { name: 'ipcRenderer', re: /ipcRenderer/ },
  { name: 'require(electron)', re: /require\(['"]electron['"]\)/ },
  { name: 'process.env', re: /process\.env/ },
  { name: 'nodeIntegration API', re: /window\.require/ },
];

const files = walk(SRC);
console.log(`扫描 ${files.length} 个前端文件\n`);

const hits = {};
for (const p of patterns) hits[p.name] = [];

for (const f of files) {
  const c = fs.readFileSync(f, 'utf8');
  const lines = c.split('\n');
  for (const p of patterns) {
    lines.forEach((line, i) => {
      if (p.re.test(line)) {
        hits[p.name].push({
          file: path.relative(SRC, f),
          line: i + 1,
          text: line.trim().slice(0, 80),
        });
      }
    });
  }
}

let total = 0;
for (const [name, list] of Object.entries(hits)) {
  if (list.length === 0) {
    console.log(`✓ ${name}: 无引用`);
    continue;
  }
  total += list.length;
  console.log(`\n⚠ ${name}: ${list.length} 处`);
  for (const h of list.slice(0, 8)) {
    console.log(`    ${h.file}:${h.line}`);
    console.log(`      ${h.text}`);
  }
  if (list.length > 8) console.log(`    …还有 ${list.length - 8} 处`);
}

console.log('\n=== 结论 ===');
if (total === 0) {
  console.log('前端完全不依赖 Electron API，可直接在 Wails 里运行');
} else {
  console.log(`还有 ${total} 处 Electron 依赖需要处理`);
}
