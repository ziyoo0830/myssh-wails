import React, { useEffect } from 'react';
import { useApp, init, getTerminal, applyTheme, openDialog } from './store.js';
import Workarea from './components/Workarea.jsx';
import AgentDetail from './components/AgentDetail.jsx';
import AgentAttention from './components/AgentAttention.jsx';
import StatusBar from './components/StatusBar.jsx';
import DialogHost from './components/DialogHost.jsx';
import ContextMenu from './components/ContextMenu.jsx';
import ToastHost from './components/ToastHost.jsx';
import { useShortcuts } from './lib/shortcuts.js';
// Loaded last so it can refine every component style below it.
import './macos.css';
import './crt.css';
import './tui.css';

/**
 * Applies settings.theme ("light" | "dark" | "system") to <html data-theme>.
 * For "system" the OS preference is tracked live so the UI follows it without
 * a reload. applyTheme() is idempotent and safe under StrictMode.
 */
function useTheme() {
  const s = useApp();
  const theme = s.settings.theme || 'system';
  useEffect(() => {
    applyTheme(theme);
    if (theme !== 'system' || typeof window === 'undefined' || !window.matchMedia) return undefined;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    }
    // Safari < 14
    if (typeof query.addListener === 'function') {
      query.addListener(onChange);
      return () => query.removeListener(onChange);
    }
    return undefined;
  }, [theme]);
}

export default function App() {
  const s = useApp();
  useTheme();
  useShortcuts();
  useEffect(() => {
    init();
  }, []);
  /*
   * 不再启动后台远程监控：agent 状态来自终端里的 OSC 7501 上报，
   * 由 TerminalSession 自己推给 store，不需要定时 SSH 扫描。
   */
  // 首次启动介绍一次 agent 自动汇报（只显示一次）
  useEffect(() => {
    const timer = setTimeout(() => {
      if (typeof window === 'undefined' || typeof window.Notification !== 'function') return;
      let asked = '1';
      try {
        asked = localStorage.getItem('myssh.agentIntroShown') || '';
      } catch {
        /* 隐私模式下读不到存储，那就每次都问一次也无妨 */
        asked = '';
      }
      if (asked === '1') return;
      openDialog('notify-intro');
    }, 2500);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    const terminal = getTerminal();
    if (terminal) setTimeout(() => terminal.fit(), 20);
  }, [s.activeTabId]);
  return (
    <div id="app" className={s.settings.menuCollapsed ? 'menubar-collapsed' : ''}>
      {/* 会话面板已移除：打开会话用首页的会话列表 */}
      <main id="main">
        <Workarea />
        <AgentDetail />
      </main>
      {s.settings.showStatus && <StatusBar />}
      <DialogHost />
      <AgentAttention />
      <ContextMenu />
      <ToastHost />
    </div>
  );
}
