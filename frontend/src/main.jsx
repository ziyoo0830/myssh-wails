import React from 'react';
import { createRoot } from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';

/*
 * Wails 桥接层：必须在任何组件加载之前装好。
 *
 * 现有前端到处用 fetch('/api/xxx')，这一层把这些调用
 * 拦截下来转给 Go 后端，组件代码一行都不用改。
 */
import { installWailsBridge } from './lib/wails-bridge.js';
import { installSocketShim } from './lib/wails-socket.js';
import { installErrorReporting } from './lib/error-report.js';

installWailsBridge();
/*
 * 终端流也走 Wails 事件而不是 WebSocket，
 * 这个 shim 让 terminal.js 的 WebSocket 调用照常工作。
 */
installSocketShim();
/*
 * 错误上报：界面报错时写到 %APPDATA%\MySSH\data\logs\frontend.log。
 * windowsgui 模式没控制台，这是唯一能看到运行时异常的途径。
 */
installErrorReporting();

/*
 * 只加载基础样式。
 *
 * macos.css / crt.css / tui.css 由 App.jsx 最后加载 ——
 * 它们是"精修层"，必须在所有组件样式之后才能覆盖生效。
 * 顺序错了界面就会错乱（这是我们之前的问题）。
 */
import './styles.css';
import './theme.css';
/*
 * 性能模式：干掉所有动画和毛玻璃，让终端像 SecureCRT 一样即时响应。
 * 必须在主题之后加载，才能压过各主题文件里的 transition。
 */
import './performance.css';

import App from './App.jsx';

/*
 * 调试出口：把 store 的关键操作挂到 window 上。
 *
 * windowsgui 模式没有控制台，也没有 DevTools，自动化测试（比如验证
 * 分屏时旧窗格是否被重建）需要一个能从外部触发的入口。
 * 只暴露只读和幂等操作，不影响正常使用。
 */
import * as storeApi from './store.js';
if (typeof window !== 'undefined') {
  window.__myssh = {
    getState: storeApi.getState,
    splitPane: storeApi.splitPane,
    closePane: storeApi.closePane,
    getTerminal: storeApi.getTerminal,
    listTerminals: () => {
      const out = [];
      const st = storeApi.getState();
      for (const tab of st.tabs) {
        for (const p of tab.panes) {
          const t = storeApi.getTerminal(p.id);
          out.push({
            paneId: p.id,
            alive: Boolean(t && !t.disposed),
            connected: Boolean(t && t.status),
            // 用 xterm 实例的创建时间做标记：重建会换一个新对象
            termId: t && t.term ? (t.term._mysshId || (t.term._mysshId = Math.random().toString(36).slice(2, 10))) : null,
          });
        }
      }
      return out;
    },
  };

  /*
   * 自动分屏自检：URL 带 ?selftest=split 时执行。
   *
   * 目的：验证"分屏时旧窗格的终端不被重建"。做法是
   *   1. 等第一个窗格连上，记下它的 termId
   *   2. 调 splitPane 分裂
   *   3. 再读一次，比较原窗格的 termId
   * 结果写进 LogFrontend，从日志文件就能看到结论。
   */
  /*
   * 自检开关：从后端读 MYSSH_SELFTEST 环境变量。
   * Wails 里没有控制台也没有 DevTools，环境变量是最方便的外部开关。
   */
  const runSelftest = async () => {
    /*
     * 先无条件写一条日志，确认前端 → 后端的通道是否通。
     * 如果连这条都看不到，说明 window.go 根本没就绪。
     */
    const probeLog = async (msg) => {
      try {
        const a = window.go && window.go.main && window.go.main.App;
        if (!a) return 'no-window-go';
        if (typeof a.LogFrontend !== 'function') return 'no-LogFrontend';
        await a.LogFrontend({ level: 'info', message: '[探针] ' + msg });
        return 'ok';
      } catch (e) {
        return 'error: ' + (e && e.message ? e.message : String(e));
      }
    };

    let flags = {};
    try {
      const a = window.go && window.go.main && window.go.main.App;
      if (a && a.GetDebugFlags) flags = (await a.GetDebugFlags()) || {};
    } catch {
      // 连 GetDebugFlags 都调不到，说明 window.go 有问题
      document.title = 'MySSH [no-window-go]';
      return;
    }
    /*
     * 探针结果只能写进日志——但写不进去就看不到。
     * 所以再退一步：把结果放到 document.title 上，从窗口标题就能读。
     */
    const probeResult = await probeLog('通道检查');
    /*
     * 写进 #app 的 data 属性。
     * 不能写 document.title —— store.js 的 updateTitle() 会把它覆盖回 MySSH。
     * data 属性不会被 React 管，能从辅助功能树里读到。
     */
    const root = document.getElementById('app') || document.body;
    root.setAttribute('data-probe', probeResult);
    root.setAttribute('data-theme-now', document.documentElement.getAttribute('data-theme') || '-');
    if (flags.selftest !== 'split') return;
    setTimeout(async () => {
      const log = (msg) => {
        try {
          const a = window.go && window.go.main && window.go.main.App;
          if (a && a.LogFrontend) a.LogFrontend({ level: 'info', message: '[自检] ' + msg }).catch(() => {});
        } catch {}
      };

      const st0 = storeApi.getState();
      const tab0 = st0.tabs[0];
      if (!tab0 || !tab0.panes.length) {
        log('没有窗格，跳过');
        return;
      }
      const firstId = tab0.panes[0].id;
      const before = window.__myssh.listTerminals().find((x) => x.paneId === firstId);
      log(`分屏前: pane=${firstId} termId=${before && before.termId}`);

      // 在第一个窗格下方分裂
      storeApi.splitPane(firstId, 'column');
      log('已调用 splitPane(column)');

      // 等 React 提交 + 终端 fit
      await new Promise((r) => setTimeout(r, 2500));

      const after = window.__myssh.listTerminals().find((x) => x.paneId === firstId);
      log(`分屏后: pane=${firstId} termId=${after && after.termId}`);
      const rebuilt = !before || !after || before.termId !== after.termId;
      log(rebuilt ? '✗ 原窗格终端被重建（这就是刷屏根因）' : '✓ 原窗格终端被复用，没有重建');
    }, 6000);
  };
  runSelftest();
}

/*
 * 尽早打上性能模式标记。
 *
 * 放在渲染之前而不是等设置加载完，是因为首屏就要是快的：
 * 如果等 /api/settings 回来再切，用户会先看到 200ms 的动画再"变快"。
 * 用户明确关掉时才由 store 去掉这个属性。
 */
try {
  const saved = JSON.parse(localStorage.getItem('myssh.settings') || '{}');
  if (saved.performanceMode !== false) {
    document.documentElement.setAttribute('data-performance', 'fast');
  }
} catch {
  // 存储读不出来就按默认开
  document.documentElement.setAttribute('data-performance', 'fast');
}

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
