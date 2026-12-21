import React, { useEffect, useState } from 'react';
import { activePane, useApp } from '../store.js';
import { STATE_LABEL } from '../lib/agent-detect.js';
import WindowControls from './WindowControls.jsx';

const STATUS_LABEL = {
  idle: '未连接',
  connecting: '连接中…',
  connected: '已连接',
  disconnected: '已断开',
  error: '连接失败',
};
const AUTH_LABEL = {
  password: '密码',
  publickey: '公钥',
  'keyboard-interactive': '键盘交互',
  agent: 'Agent',
  auto: '自动',
};

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

export default function StatusBar() {
  const s = useApp();
  const pane = activePane();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const status = pane ? pane.status : 'idle';
  const agent = pane && pane.agent;
  const tab = pane ? s.tabs.find((t) => t.id === pane.tabId) : null;
  return (
    <footer id="statusbar" aria-label="连接状态">
      <span className="status-seg" id="stSessionTitle" title={pane ? pane.name : '未连接'}>
        {pane ? `${pane.name} — ${STATUS_LABEL[pane.status] || ''}` : '未连接'}
      </span>
      <span className="status-seg state" id="stState">
        <i className={`led ${status === 'idle' ? '' : status}`} aria-hidden="true" />
        <span id="stStateText">{STATUS_LABEL[status] || status}</span>
      </span>
      <span className="status-seg" id="stHost">
        {pane ? `${pane.session.username}@${pane.session.host}:${pane.session.port}` : '—'}
      </span>
      <span
        className={`status-seg agent ${agent ? agent.state : 'empty'}`}
        id="stAgent"
        title={agent ? agent.label : '未检测到代理'}
      >
        {agent && <i className="agent-pill-dot" aria-hidden="true" />}
        <span>
          {agent ? `${agent.label} · ${STATE_LABEL[agent.state] || agent.state}` : '—'}
        </span>
      </span>
      <span className="status-seg" id="stProto" title={pane && pane.info ? pane.info.serverVersion : 'SSH-2.0'}>
        SSH2
      </span>
      <span className="status-seg" id="stAuth">
        {pane && pane.info ? AUTH_LABEL[pane.info.auth] || '—' : '—'}
      </span>
      <span className="status-seg" id="stSize">
        {pane ? `${pane.size.cols} x ${pane.size.rows}` : '—'}
      </span>
      <span className="status-seg" id="stUptime">
        {pane && pane.connectedAt ? formatDuration(now - pane.connectedAt) : '00:00:00'}
      </span>
      <span
        className={`status-seg log${pane && pane.logPath ? ' on' : ''}`}
        id="stLog"
        title={pane && pane.logPath ? pane.logPath : '会话日志'}
      >
        <span>LOG</span>
        <i className="status-log-dot" aria-hidden="true" />
      </span>
      {tab && tab.panes.length > 1 && (
        <span className="status-seg" id="stPane">
          {`${tab.panes.findIndex((p) => p.id === pane.id) + 1}/${tab.panes.length}`}
        </span>
      )}
      <span className="status-spacer" aria-hidden="true" />
      <span className="status-seg" id="stClock" title="本地时间">
        {new Date(now).toLocaleTimeString('zh-CN', { hour12: false })}
      </span>
      {/* 侧边栏收起时，窗口按钮挪到状态栏，保证无边框窗口随时可控 */}
      <span className="status-win" aria-hidden="false">
        <WindowControls />
      </span>
    </footer>
  );
}
