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
