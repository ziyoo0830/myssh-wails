import React from 'react';
import { activePane, closePane, getTerminal, setFilter, setSidePanel, splitPane, useApp } from '../store.js';
import { runAction } from '../lib/menu-actions.js';
import { toggleSftp } from '../lib/sftp.js';
import Icon from './Icon.jsx';

const STATUS_CONNECTED = new Set(['connected', 'connecting']);
const STATUS_DISCONNECTED = new Set(['disconnected', 'error']);

export default function Toolbar() {
  const s = useApp();
  const pane = activePane();
  const tab = pane ? s.tabs.find((t) => t.id === pane.tabId) || null : null;
  const selectedSession =
    s.selectedKind === 'session' ? s.data.sessions.find((x) => x.id === s.selectedId) || null : null;
  const selectedFolder =
    s.selectedKind === 'folder' ? s.data.folders.find((x) => x.id === s.selectedId) || null : null;

  const status = pane ? pane.status : 'idle';
  const canDisconnect = Boolean(pane && STATUS_CONNECTED.has(status));
  const canReconnect = Boolean(pane && STATUS_DISCONNECTED.has(status));
  const canSftp = Boolean(pane && status === 'connected');
  const canLog = Boolean(pane && status === 'connected');
  const canConnect = Boolean(selectedSession);
  const canProperties = Boolean(pane || selectedSession || selectedFolder);
  const canSplit = Boolean(pane && tab && tab.panes.length < 8);

  const button = (action, icon, label, title, enabled, onClick) => (
    <button
      className={`tb-btn${enabled === false ? ' disabled' : ''}`}
      data-action={action}
      title={title}
      disabled={enabled === false}
      onClick={onClick || (() => runAction(action))}
    >
      <Icon name={icon} />
      <span className="tb-label">{label}</span>
    </button>
  );

  return (
    <div id="toolbar">
      {button('new-session', 'newSession', '新建会话', '新建会话 (Ctrl+N)')}
      {button('quick-connect', 'bolt', '快速连接', '快速连接 (Alt+Q)')}
      <div className="tb-sep" />
      {button('connect', 'connect', '连接', '连接当前选中的会话', canConnect)}
      {button('disconnect', 'disconnect', '断开', '断开当前窗格', canDisconnect)}
      {button('reconnect', 'reconnect', '重连', '重新连接', canReconnect)}
      <div className="tb-sep" />
      {button('split-right', 'splitRight', '左右分屏', '左右分屏 (Ctrl+Shift+D)', canSplit, () =>
        pane && splitPane(pane.id, 'row')
      )}
      {button('split-down', 'splitDown', '上下分屏', '上下分屏 (Ctrl+Shift+E)', canSplit, () =>
        pane && splitPane(pane.id, 'column')
      )}
      {button('close-pane', 'close', '关闭窗格', '关闭当前窗格 (Ctrl+W)', Boolean(pane), () =>
        pane && closePane(pane.id)
      )}
      <div className="tb-sep" />
      {button('sftp', 'sftp', 'SFTP', 'SFTP 文件传输 (Ctrl+Shift+S)', canSftp, toggleSftp)}
      {button('agent-center', 'agent', '代理', '代理中心：远程监控 AI 代理', undefined, () =>
        setSidePanel('agents')
      )}
      {button('log', 'log', '日志', '开始 / 停止会话日志 (Ctrl+Shift+L)', canLog)}
      <div className="tb-sep" />
      {button('properties', 'settings', '属性', '会话属性', canProperties, () =>
        runAction('properties')
      )}
      {button('find', 'search', '查找', '查找 (Ctrl+F)')}
      {button('font-smaller', 'fontDown', '字体-', '减小字体')}
      {button('font-larger', 'fontUp', '字体+', '增大字体')}
      <div className="tb-spacer" />
      <input
        className="tb-filter"
        id="sessionFilter"
        type="search"
        placeholder="过滤会话…"
        title="在会话管理器中过滤"
        value={s.filter}
        onChange={(event) => setFilter(event.target.value)}
      />
    </div>
  );
}
