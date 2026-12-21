import { useEffect } from 'react';
import {
  getState,
  getTerminal,
  activateTab,
  activatePane,
  closeDialog,
  openDialog,
  paneOrder,
  toggleMenuCollapsed,
} from '../store.js';
import { runAction } from './menu-actions.js';

function isTypingTarget(target) {
  if (!target || !target.tagName) return false;
  const tag = target.tagName;
  if (tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA') return false;
  // xterm.js renders a hidden textarea; shortcuts must keep working there.
  return !(target.closest && target.closest('.xterm'));
}

/**
 * Ctrl+K 只关心「当前窗格里的那个 agent」。
 * 优先用窗格绑定的 tmux 会话名（点「前台」进来时就是 hermes-xxx），
 * 拿不到时退而求其次：把窗格最近几十行画面带过去，让面板按画面去匹配。
 */
function focusOf(pane) {
  const session = pane.session || {};
  const startCommand = String(session.startCommand || '');
  const attach = startCommand.match(/tmux\s+attach\s+-t\s+['"]?([^\s'"]+)/i);
  let tmuxSession = attach ? attach[1] : '';
  if (!tmuxSession && /^hermes-/.test(String(session.name || ''))) tmuxSession = String(session.name);

  let tail = [];
  try {
    const terminal = getTerminal(pane.id);
    if (terminal && typeof terminal.readBottomLines === 'function') tail = terminal.readBottomLines(40);
  } catch {
    /* 窗格还没就绪就算了 */
  }

  return { host: session.host || '', tmuxSession, tail };
}

/**
 * Global keyboard shortcuts, matching the pre-React app's keydown handler:
 * Ctrl+N / Alt+Q, Ctrl+W, Ctrl+Tab, Ctrl+1..9, Ctrl+Shift+C/V, Ctrl+F,
 * Ctrl+S, Ctrl+Shift+S/L, Ctrl+= / Ctrl+-, F11, plus Ctrl+K (agent status
 * palette) and Ctrl+Shift+M (collapse / expand the menu bar).
 *
 * Mounted once by <MenuBar />. Dispatches through runAction() so menu items,
 * toolbar buttons and shortcuts share one code path.
 */
export function handleShortcut(event) {
  if (isTypingTarget(event.target)) return;
 

  if (event.key === 'F11') {
    event.preventDefault();
    runAction('fullscreen');
    return;
  }

  const ctrl = event.ctrlKey || event.metaKey;

  if (ctrl && !event.altKey && event.code === 'KeyK') {
    event.preventDefault();
    /*
     * Ctrl+K 只负责 agent 状态：没有已连接的会话时什么都不做
     * （命令面板已经移除，未连接时按 Ctrl+K 不应该弹出任何东西）。
     */
    const tab = getState().tabs.find((t) => t.id === getState().activeTabId);
    const pane = tab && tab.panes.find((p) => p.id === tab.activePaneId);
    if (pane && pane.session && pane.status === 'connected') {
      /* 已经开着就先关掉，免得连按几次叠出一堆面板 */
      for (const dialog of getState().dialogs.filter((item) => item.type === 'agents')) {
        closeDialog(dialog.id, true);
      }
      openDialog('agents', { focus: focusOf(pane) });
    }
    return;
  }
  if (ctrl && event.shiftKey && event.code === 'KeyM') {
    event.preventDefault();
    toggleMenuCollapsed();
    return;
  }
  if (ctrl && event.shiftKey && event.code === 'KeyC') {
    event.preventDefault();
    runAction('copy');
    return;
  }
  // Ctrl+V：文件→上传 /tmp，大段文字→存 /tmp 文件，普通文字→直接粘贴
  if (ctrl && !event.shiftKey && event.code === 'KeyV') {
    // getTerminal() 不传参数时返回「当前窗格」的终端（terminals 按 paneId 存）
    const terminal = getTerminal();
    if (terminal) {
      event.preventDefault();
      event.stopPropagation();
      terminal.smartPaste();
      return;
    }
  }
  if (ctrl && event.shiftKey && event.code === 'KeyV') {
    event.preventDefault();
    runAction('paste');
    return;
  }
  if (ctrl && !event.shiftKey && event.code === 'KeyF') {
    event.preventDefault();
    runAction('find');
    return;
  }
  if (ctrl && event.shiftKey && event.code === 'KeyS') {
    event.preventDefault();
    runAction('sftp');
    return;
  }
  if (ctrl && event.shiftKey && event.code === 'KeyL') {
    event.preventDefault();
    runAction('log');
    return;
  }
  if (ctrl && event.shiftKey && event.code === 'KeyD') {
    event.preventDefault();
    runAction('split-right');
    return;
  }
  if (ctrl && event.shiftKey && event.code === 'KeyE') {
    event.preventDefault();
    runAction('split-down');
    return;
  }
  if (ctrl && !event.shiftKey && event.code === 'Comma') {
    event.preventDefault();
    runAction('settings');
    return;
  }
  if (ctrl && !event.shiftKey && event.code === 'KeyW') {
    event.preventDefault();
    const s = getState();
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    runAction(tab && tab.panes.length > 1 ? 'close-pane' : 'close-tab');
    return;
  }
  if (ctrl && !event.shiftKey && event.code === 'KeyN') {
    event.preventDefault();
    runAction('new-session');
    return;
  }
  if (ctrl && !event.shiftKey && event.code === 'KeyS') {
    event.preventDefault();
    runAction('save-sessions');
    return;
  }
  // Ctrl+Shift+P：会话属性（命令面板移除后需要一个入口）
  if (ctrl && event.shiftKey && event.code === 'KeyP') {
    event.preventDefault();
    runAction('properties');
    return;
  }
  if (event.altKey && !ctrl && event.code === 'KeyQ') {
    event.preventDefault();
    runAction('quick-connect');
    return;
  }
  if (ctrl && event.code === 'Tab') {
    event.preventDefault();
    runAction(event.shiftKey ? 'prev-tab' : 'next-tab');
    return;
  }
  if (ctrl && /^Digit[1-9]$/.test(event.code)) {
    event.preventDefault();
    const index = Number(event.code.slice(5)) - 1;
    const tab = getState().tabs[index];
    if (tab) activateTab(tab.id);
    return;
  }
  // Alt+数字：切到当前标签页里的第 N 个窗格（从左到右、从上到下）
  if (event.altKey && !ctrl && /^Digit[1-9]$/.test(event.code)) {
    event.preventDefault();
    // 必须拦住：否则 xterm 仍会把 Alt+数字 发给 shell，bash 会进入 (arg: n) 计数模式
    event.stopPropagation();
    event.stopImmediatePropagation();
    const s = getState();
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    if (!tab) return;
    const id = paneOrder(tab)[Number(event.code.slice(5)) - 1];
    if (id && id !== tab.activePaneId) activatePane(tab.id, id);
    return;
  }
  if (ctrl && (event.key === '=' || event.key === '+')) {
    event.preventDefault();
    runAction('font-larger');
    return;
  }
  if (ctrl && event.key === '-') {
    event.preventDefault();
    runAction('font-smaller');
  }
}

export function useShortcuts() {
  useEffect(() => {
    const onKeyDown = (event) => handleShortcut(event);
    // 用捕获阶段：xterm 会吞掉 Alt+数字（当成 ESC 前缀），必须先拦下来
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);
}
