import {
  getState,
  getTerminal,
  openDialog,
  persistSessions,
  toast,
  activateTab,
  closeTab,
  closeAllTabs,
  closeOtherTabs,
  setSettings,
  openSession,
  findSession,
  setSidePanel,
  updateTab,
  updatePane,
  activePane,
  splitPane,
  closePane,
  closeActivePane,
  setTheme,
  toggleMenuCollapsed,
} from '../store.js';
import { toggleSftp } from './sftp.js';
import { COLOR_SCHEMES } from './themes.js';

const FONT_MIN = 8;
const FONT_MAX = 40;

function activeTab(s = getState()) {
  return s.tabs.find((t) => t.id === s.activeTabId) || null;
}

function activePaneObj(s = getState()) {
  return activePane();
}

function selectedSession(s = getState()) {
  if (s.selectedKind !== 'session') return null;
  return findSession(s.selectedId);
}

function terminalFor(pane) {
  return pane ? getTerminal(pane.id) : null;
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    if (document.documentElement.requestFullscreen) {
      const result = document.documentElement.requestFullscreen();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    }
  } else if (document.exitFullscreen) {
    document.exitFullscreen();
  }
}

function applyFontSize(size) {
  const s = getState();
  const pane = activePaneObj(s);
  let next = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(Number(size) || s.settings.fontSize)));
  const terminal = terminalFor(pane);
  let handled = false;
  if (terminal && typeof terminal.setFontSize === 'function') {
    const applied = terminal.setFontSize(next);
    handled = true;
    if (typeof applied === 'number' && Number.isFinite(applied)) {
      next = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(applied)));
    }
  }
  // The terminal instance already writes session.fontSize via updateTab(); only
  // patch the store ourselves when there is no live terminal to do it.
  const current = activePaneObj(getState());
  if (!handled && current) {
    updatePane(current.id, { session: { ...current.session, fontSize: next } });
  }
  setSettings({ fontSize: next });
}

function applyScheme(id) {
  if (!COLOR_SCHEMES[id]) return;
  const s = getState();
  const pane = activePaneObj(s);
  const terminal = terminalFor(pane);
  let handled = false;
  if (terminal && typeof terminal.setScheme === 'function') {
    terminal.setScheme(id);
    handled = true;
  }
  const current = activePaneObj(getState());
  if (!handled && current) {
    updatePane(current.id, { session: { ...current.session, colorScheme: id } });
  }
  setSettings({ scheme: id });
}

function cycleTab(delta) {
  const s = getState();
  if (s.tabs.length < 2) return;
  const index = s.tabs.findIndex((t) => t.id === s.activeTabId);
  if (index < 0) {
    activateTab(s.tabs[0].id);
    return;
  }
  const next = (index + delta + s.tabs.length) % s.tabs.length;
  activateTab(s.tabs[next].id);
}

function showProperties() {
  const s = getState();
  const pane = activePaneObj(s);
  const session = selectedSession(s) || (pane && pane.session);
  if (session) {
    openDialog('properties', { session });
    return;
  }
  toast('请选择会话或打开标签页');
}

function uploadToSftp() {
  const s = getState();
  if (!s.tabs.length) {
    toggleSftp(); // reports "please connect first"
    return;
  }
  if (!s.sftp.open) toggleSftp();
  // The SFTP panel mounts in the same React commit; give it a tick to render
  // its hidden <input type="file"> before opening the picker.
  setTimeout(() => {
    const input =
      document.querySelector('#sftpPanel input[type="file"]') || document.getElementById('sftpFileInput');
    if (input) input.click();
    else toast('SFTP 面板尚未就绪，请稍后重试');
  }, 250);
}

/**
 * Run a legacy menu/toolbar action string (the same strings the pre-React app
 * dispatched from data-action attributes and menu definitions).
 */
export function runAction(action) {
  if (!action) return;
  const s = getState();
  const pane = activePaneObj(s);
  const terminal = terminalFor(pane);

  switch (action) {
    case 'new-session':
      openDialog('properties', { session: null });
      break;
    case 'quick-connect': {
      const prefill = selectedSession(s);
      openDialog('quick-connect', {
        prefill: prefill
          ? {
              host: prefill.host,
              port: prefill.port,
              username: prefill.username,
              auth: prefill.auth,
            }
          : {},
      });
      break;
    }
    case 'save-sessions':
      persistSessions().then(() => toast('会话列表已保存'));
      break;
    case 'close-tab':
      if (s.activeTabId) closeTab(s.activeTabId);
      break;
    case 'close-pane':
      closeActivePane();
      break;
    case 'split-right':
      if (pane) splitPane(pane.id, 'row');
      else toast('请先打开一个窗格');
      break;
    case 'split-down':
      if (pane) splitPane(pane.id, 'column');
      else toast('请先打开一个窗格');
      break;
    case 'close-all-tabs':
      closeAllTabs();
      break;
    case 'close-other-tabs':
      closeOtherTabs();
      break;
    case 'exit':
      closeAllTabs();
      toast('所有会话已断开。可以直接关闭浏览器标签页。');
      try {
        window.close();
      } catch {
        /* browser may refuse to close a non-script-opened tab */
      }
      break;
    case 'copy':
      if (terminal && typeof terminal.copySelection === 'function') terminal.copySelection();
      break;
    case 'paste':
      if (terminal && typeof terminal.pasteClipboard === 'function') terminal.pasteClipboard();
      break;
    case 'select-all':
      if (terminal && typeof terminal.selectAll === 'function') terminal.selectAll();
      break;
    case 'find':
      if (terminal && typeof terminal.toggleFind === 'function') terminal.toggleFind(true);
      break;
    case 'clear':
      if (terminal && typeof terminal.clear === 'function') terminal.clear();
      break;
    case 'toggle-toolbar':
      setSettings({ showToolbar: !getState().settings.showToolbar });
      break;
    case 'toggle-status':
      setSettings({ showStatus: !getState().settings.showStatus });
      break;
    case 'dock-left':
    case 'dock-right':
    case 'dock-top':
    case 'dock-bottom':
      setSettings({ dock: action.slice(5) });
      break;
    case 'toggle-menu':
      toggleMenuCollapsed();
      break;
    case 'theme-light':
      setTheme('light');
      break;
    case 'theme-dark':
      setTheme('dark');
      break;
    case 'theme-system':
      setTheme('system');
      break;
    case 'theme-crt':
      setTheme('crt');
      break;
    case 'run-script': {
      if (!terminal) {
        toast('请先打开一个会话');
        break;
      }
      // 脚本就是一个文本文件，逐行发送到当前会话
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = '.txt,.sh,.scr,.cmd,.log,text/plain';
      picker.addEventListener('change', async () => {
        const file = picker.files && picker.files[0];
        if (!file) return;
        try {
          const text = await file.text();
          if (typeof terminal.runScript === 'function') {
            terminal.runScript(text);
            toast(`开始执行脚本：${file.name}`);
          }
        } catch (err) {
          toast('读取脚本失败：' + (err && err.message ? err.message : err));
        }
      });
      picker.click();
      break;
    }
    case 'stop-script': {
      if (terminal && typeof terminal.stopScript === 'function') terminal.stopScript();
      toast('已停止脚本');
      break;
    }
    case 'cycle-theme': {
      const current = getState().settings.theme || 'system';
      const next = current === 'system' ? 'light' : current === 'light' ? 'dark' : 'system';
      setTheme(next);
      break;
    }
    case 'font-larger': {
      const base = pane && Number.isFinite(pane.session.fontSize) ? pane.session.fontSize : getState().settings.fontSize;
      applyFontSize(base + 1);
      break;
    }
    case 'font-smaller': {
      const base = pane && Number.isFinite(pane.session.fontSize) ? pane.session.fontSize : getState().settings.fontSize;
      applyFontSize(base - 1);
      break;
    }
    case 'font-reset':
      applyFontSize(14);
      break;
    case 'fullscreen':
      toggleFullscreen();
      break;
    case 'next-tab':
      cycleTab(1);
      break;
    case 'prev-tab':
      cycleTab(-1);
      break;
    case 'known-hosts':
      openDialog('known-hosts');
      break;
    case 'shortcuts':
      openDialog('shortcuts');
      break;
    case 'dock-help':
      openDialog('dock-help');
      break;
    case 'settings':
      openDialog('settings');
      break;
    case 'about':
      openDialog('about');
      break;
    case 'log':
      if (terminal && typeof terminal.toggleLog === 'function') terminal.toggleLog();
      else if (pane) toast('终端尚未就绪，请稍后再试');
      else toast('请先连接一个会话');
      break;
    case 'sftp':
      toggleSftp();
      break;
    case 'sftp-upload':
      uploadToSftp();
      break;
    case 'agent-center':
      setSidePanel('agents');
      break;
    case 'properties':
      showProperties();
      break;
    case 'connect': {
      const session = selectedSession(s);
      if (!session) {
        toast('请先在会话管理器中选择一个会话');
        break;
      }
      openSession({
        ...session,
        fontSize: session.fontSize || getState().settings.fontSize,
        colorScheme: session.colorScheme || getState().settings.scheme,
      });
      break;
    }
    case 'disconnect':
      if (terminal && typeof terminal.disconnect === 'function') terminal.disconnect();
      else toast(pane ? '终端尚未就绪，请稍后再试' : '当前没有活动窗格');
      break;
    case 'reconnect':
      if (terminal && typeof terminal.reconnect === 'function') terminal.reconnect();
      else toast(pane ? '终端尚未就绪，请稍后再试' : '当前没有活动窗格');
      break;
    default:
      if (action.startsWith('scheme:')) {
        applyScheme(action.slice('scheme:'.length));
        return;
      }
      break;
  }
}

function schemeItems(s, pane) {
  const current = (pane && pane.session.colorScheme) || s.settings.scheme;
  return Object.entries(COLOR_SCHEMES).map(([id, scheme]) => ({
    label: scheme.label,
    icon: 'palette',
    checked: id === current,
    action: `scheme:${id}`,
  }));
}

function themeItems(s) {
  const current = s.settings.theme || 'system';
  return [
    { label: '跟随系统', icon: 'monitor', checked: current === 'system', action: 'theme-system' },
    { label: '浅色', icon: 'sun', checked: current === 'light', action: 'theme-light' },
    { label: '深色', icon: 'moon', checked: current === 'dark', action: 'theme-dark' },
    { label: 'SecureCRT', icon: 'terminal', checked: current === 'crt', action: 'theme-crt' },
  ];
}

/**
 * Menu bar definitions, mirroring the pre-React app's menuDefinitions().
 * Checked states are derived from the current store snapshot so they update
 * after toggles / scheme changes.
 */
export function menuDefinitions(s = getState()) {
  const pane = activePaneObj(s);
  return [
    {
      label: '',
      items: [
        { label: '新建会话…', icon: 'newSession', shortcut: 'Ctrl+N', action: 'new-session' },
        { label: '快速连接…', icon: 'bolt', shortcut: 'Alt+Q', action: 'quick-connect' },
        { label: '保存会话列表', icon: 'log', shortcut: 'Ctrl+S', action: 'save-sessions' },
      ],
    },
    {
      label: '',
      items: [
        { label: '复制', icon: 'copy', shortcut: 'Ctrl+Shift+C', action: 'copy' },
        { label: '粘贴', icon: 'paste', shortcut: 'Ctrl+Shift+V', action: 'paste' },
        { label: '全选', icon: 'check', action: 'select-all' },
        { sep: true },
        { label: '查找…', icon: 'search', shortcut: 'Ctrl+F', action: 'find' },
        { label: '清屏', icon: 'refresh', action: 'clear' },
      ],
    },
    {
      label: '',
      items: [
        { label: '状态栏', icon: 'info', checked: s.settings.showStatus, action: 'toggle-status' },
        { sep: true },
        { label: '全屏', icon: 'monitor', shortcut: 'F11', action: 'fullscreen' },
      ],
    },
    {
      label: '',
      items: [
        { label: 'SFTP 文件传输', icon: 'sftp', shortcut: 'Ctrl+Shift+S', action: 'sftp' },
      ],
    },
    {
      // 帮助这一级去掉，只留一个「关于」
      label: '',
      items: [
          { label: '帮助…', icon: 'info', action: 'dock-help' },
          { label: '关于 MySSH', icon: 'info', action: 'about' },
        ],
    },
  ];
}
