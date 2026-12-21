import React, { useEffect } from 'react';
import { useApp, init, getTerminal, applyTheme, applyPerformanceMode, openDialog } from './store.js';
import Workarea from './components/Workarea.jsx';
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
    /*
     * 性能模式和主题一起应用：设置改了要立刻生效，
     * 不用等下一次重启才看到动画消失。
     */
    const perf = s.settings.performanceMode !== false;
    useEffect(() => {
      applyPerformanceMode(perf);
    }, [perf]);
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
  // 首次启动询问一次桌面通知权限（只问一次）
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
      </main>
      {s.settings.showStatus && <StatusBar />}
      <DialogHost />
      <ContextMenu />
      <ToastHost />
    </div>
  );
}
