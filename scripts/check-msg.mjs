import fs from 'node:fs';

const s = fs.readFileSync('frontend/src/lib/terminal.js', 'utf8');

// 检查那行"正在连接"是否还在
const hasOldLine = s.includes('writeLine(') && /writeLine\(\s*`\\x1b\[1;33m正在/.test(s);
console.log('旧的 writeLine 提示:', hasOldLine ? '仍存在 ✗' : '已删除 ✓');

// 检查新注释是否在
console.log('新注释:', s.includes('不在这里写') ? '已添加 ✓' : '缺失 ✗');

// 统计 writeLine 调用次数
const count = (s.match(/this\.writeLine\(/g) || []).length;
console.log('writeLine 调用数:', count);
