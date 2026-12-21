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

installWailsBridge();
/*
 * 终端流也走 Wails 事件而不是 WebSocket，
 * 这个 shim 让 terminal.js 的 WebSocket 调用照常工作。
 */
installSocketShim();

import './styles.css';
import './theme.css';
import './macos.css';
import './sidebar.css';
import './dialogs.css';
import './workspace.css';
import './menubar.css';
import './crt.css';
import './tui.css';
import App from './App.jsx';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
