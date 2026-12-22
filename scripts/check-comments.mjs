/**
 * 检查 JS 文件里注释是否闭合。
 *
 * 删代码时容易留下 /** 或 /* 开头没闭合的注释，
 * 它会把后面的一大段代码（包括方法定义）吞进注释里。
 * 语法上可能仍然合法，但运行时方法就不存在了。
 *
 * 典型症状：this.xxx is not a function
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

let problems = 0;

for (const file of walk(SRC)) {
  const src = fs.readFileSync(file, 'utf8');
  const lines = src.split('\n');

  let inBlock = false;
  let blockStart = 0;
  let inString = null;

  lines.forEach((line, i) => {
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      const n = line[j + 1];

      // 跳过字符串（简化处理：只看 // 和 /* */）
      if (!inBlock && (c === '"' || c === "'" || c === '`')) {
        // 粗略跳过：找到配对的引号
        let k = j + 1;
        while (k < line.length && line[k] !== c) {
          if (line[k] === '\\') k++;
          k++;
        }
        j = k;
        continue;
      }

      if (!inBlock && c === '/' && n === '/') break; // 行注释，本行结束
      if (!inBlock && c === '/' && n === '*') {
        inBlock = true;
        blockStart = i + 1;
        j++;
        continue;
      }
      if (inBlock && c === '*' && n === '/') {
        inBlock = false;
        j++;
        continue;
      }
    }
  });

  if (inBlock) {
    console.log(`✗ ${path.relative(SRC, file)}: 第 ${blockStart} 行开始的块注释没有闭合`);
    problems++;
  }
}

console.log(problems === 0 ? '\n✓ 所有块注释都已闭合' : `\n✗ ${problems} 个文件有问题`);
process.exit(problems ? 1 : 0);
