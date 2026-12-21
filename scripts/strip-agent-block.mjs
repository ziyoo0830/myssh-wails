/**
 * 从 terminal.js 删除 agent 专属方法，保留通用方法。
 *
 * 要删：setAgentStatus / setAgentState / applyServerAgent / applyAgent /
 *       _notifyLiveAgent / _paneNotice / sendAgentStatus / setAgentLabel /
 *       markViewed / scheduleDetect / detectAgent
 *
 * 要留：_isActive（终端焦点判断）、readBottomLines（复制上下文用）、
 *       copyContext（右键菜单用）
 */
import fs from 'node:fs';

const FILE = 'frontend/src/lib/terminal.js';
const lines = fs.readFileSync(FILE, 'utf8').split('\n');

// 1-based 行号：删除 1054..1365（setAgentStatus 到 detectAgent 结束前）
// 1366 是 readBottomLines 开始
const START = 1054;
const END = 1365;

console.log('删除起始:', JSON.stringify(lines[START - 1].trim()));
console.log('删除结束:', JSON.stringify(lines[END - 1].trim()));
console.log('保留下一行:', JSON.stringify(lines[END].trim()));

if (!lines[START - 1].includes('setAgentStatus')) {
  console.error('起始行不是 setAgentStatus，中止');
  process.exit(1);
}
if (!lines[END].includes('readBottomLines')) {
  console.error('结束下一行不是 readBottomLines，中止');
  process.exit(1);
}

const before = lines.slice(0, START - 1);
const after = lines.slice(END);

const out = [
  ...before,
  '  /*',
  '   * agent 状态相关方法已整体移除。',
  '   *',
  '   * 原来这里有一套 OSC 7501 解析 + 终端画面推断，用来判断远程 agent',
  '   * 是工作中 / 等你确认 / 干完了，并推到侧栏和标题栏。',
  '   * 移除后终端只负责连接、输入输出、ZMODEM、查找、复制上下文。',
  '   */',
  '',
  ...after,
];

fs.writeFileSync(FILE, out.join('\n'));
console.log(`\n删除 ${END - START + 1} 行，剩余 ${out.length} 行`);
