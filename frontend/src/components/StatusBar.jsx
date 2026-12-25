import React, { useEffect, useState } from 'react';
import { activePane, useApp } from '../store.js';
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

/*
 * 时钟与连接时长拆成独立组件。
 *
 * 原来它们和 StatusBar 共用一个每秒 setNow，
 * 导致整条状态栏（含 LOG 点、窗口按钮）每秒重渲染一次，
 * 只为了刷新两个数字。拆开后 React 只协调这两个小组件。
 */
function ClockSeg() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="status-seg" id="stClock" title="本地时间">
      {new Date(now).toLocaleTimeString('zh-CN', { hour12: false })}
    </span>
  );
}

function UptimeSeg({ connectedAt }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="status-seg" id="stUptime">
      {connectedAt ? formatDuration(now - connectedAt) : '00:00:00'}
    </span>
  );
}

export default function StatusBar() {
  const s = useApp();
  const pane = activePane();
  const status = pane ? pane.status : 'idle';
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
      <span className="status-seg" id="stProto" title={pane && pane.info ? pane.info.serverVersion : 'SSH-2.0'}>
        SSH2
      </span>
      <span className="status-seg" id="stAuth">
        {pane && pane.info ? AUTH_LABEL[pane.info.auth] || '—' : '—'}
      </span>
      <span className="status-seg" id="stSize">
        {pane ? `${pane.size.cols} x ${pane.size.rows}` : '—'}
      </span>
      <UptimeSeg connectedAt={pane ? pane.connectedAt : 0} />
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
      <ClockSeg />
      {/* 侧边栏收起时，窗口按钮挪到状态栏，保证无边框窗口随时可控 */}
      <span className="status-win" aria-hidden="false">
        <WindowControls />
      </span>
    </footer>
  );
}
