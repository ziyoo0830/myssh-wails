/**
 * 在 TerminalPane 的主 effect 里插入"复用已有终端"分支。
 *
 * 文件是 CRLF 行尾，所以用正则匹配，避免手写 \r\n。
 */
import fs from 'node:fs';

const FILE = 'frontend/src/components/TerminalPane.jsx';
let src = fs.readFileSync(FILE, 'utf8');

if (src.includes('const existing = getTerminal(pane.id);')) {
  console.log('已经打过补丁，跳过');
  process.exit(0);
}

// 匹配 "    let session;\r\n    try {" 这段
const ANCHOR = /(    let session;\r?\n    try \{)/;
if (!ANCHOR.test(src)) {
  console.error('找不到锚点，中止');
  process.exit(1);
}

const REUSE = `    /*
     * 关键：分裂窗格时 React 树的层级会变。
     *
     * 比如左右两窗格时 root = split_A[leaf1, leaf2]；
     * 在 leaf2 下面再建一个窗格，split_A 的子节点变成
     * [leaf1, split_B[leaf2, leaf3]] —— leaf2 的层级从"直接子节点"
     * 降了一级，React 会把它当成新组件卸载再挂载，于是终端
     * dispose() 又 connect()，用户看到的就是整屏刷一遍。
     *
     * 对策：组件重新挂载时先看 store 里有没有这个 paneId 的会话。
     * 有的话只把 xterm 的 DOM 搬到新容器，连接和回滚内容全部保留。
     */
    const existing = getTerminal(pane.id);
    if (existing && !existing.disposed && existing.term && existing.term.element) {
      try {
        host.replaceChildren(existing.term.element);
        sessionRef.current = existing;
        existing.hostEl = host;
        existing.container = host;
        // 容器尺寸变了，重新算行列
        requestAnimationFrame(() => {
          try {
            existing.fit();
          } catch {
            /* ignore */
          }
          if (activeRef.current) existing.focus();
        });
        /*
         * cleanup 什么都不做：会话还活着，归属权在 store 里。
         * 真正销毁发生在窗格关闭时（closePane -> dispose）。
         */
        return undefined;
      } catch (err) {
        // 搬 DOM 失败就退回重建，至少能用
        try {
          const app = window.go && window.go.main && window.go.main.App;
          if (app && typeof app.LogFrontend === 'function') {
            app.LogFrontend({
              level: 'warn',
              message: '复用终端失败，退回重建: ' + (err && err.message ? err.message : String(err)),
              stack: err && err.stack ? err.stack : '',
            }).catch(() => {});
          }
        } catch {
          /* ignore */
        }
      }
    }

`;

src = src.replace(ANCHOR, REUSE + '$1');
fs.writeFileSync(FILE, src);
console.log('已插入复用分支');
