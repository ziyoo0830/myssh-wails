import React, { useEffect, useRef } from 'react';
import { useApp } from '../store.js';
import {
  REMOTE_STATUS_LABEL,
  remoteAgents,
  timeAgo,
} from '../lib/remote-agents.js';
import Icon from './Icon.jsx';
import '../sidebar.css';

const ROLE_LABEL = {
  user: '你',
  assistant: '助手',
  tool: '工具',
  'tool-result': '结果',
  raw: '输出',
  system: '系统',
};

function summaryRows(agent) {
  if (!agent) return [];
  const status = agent.status || 'idle';
  return [
    ['状态', REMOTE_STATUS_LABEL[status] || status],
    ['类型', agent.label || agent.kind || '—'],
    ['PID', agent.pid || '—'],
    ['目录', agent.cwd || '—'],
    ['会话', agent.sessionPath || '—'],
    ['活动', timeAgo(agent.lastActivity)],
  ];
}

function emptyFeedText(status) {
  const text = String(status || '');
  if (text.startsWith('活动读取失败')) return '活动读取失败。';
  if (text.includes('条活动')) return '会话文件里还没有可读的活动记录。';
  if (text.startsWith('读取 ')) return '正在读取活动…';
  if (text) return text;
  return '正在读取活动…';
}

export default function AgentDetail() {
  const s = useApp();
  const selectedId = s.remote.selectedId;
  const agent = selectedId
    ? (s.remote.agents || []).find((item) => item.id === selectedId)
    : null;
  const feed = s.remote.feed || [];
  const feedRef = useRef(null);
  const lastAgent = useRef(null);
  if (agent) lastAgent.current = agent;
  const shownAgent = agent || (selectedId ? lastAgent.current : null);

  useEffect(() => {
    const element = feedRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [feed]);

  const name = shownAgent
    ? `${shownAgent.label || shownAgent.kind || 'Agent'}${shownAgent.pid ? ' · ' + shownAgent.pid : ''}`
    : '—';

  return (
    <aside id="agentDetail" hidden={!selectedId}>
      <div className="sftp-head">
        <span className="sftp-title">
          代理活动 — <span id="agentName">{name}</span>
        </span>
        <button
          className="icon-btn"
          id="agentDetailClose"
          title="关闭代理活动"
          onClick={() => remoteAgents.closeSelection()}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="agent-summary" id="agentSummary">
        {summaryRows(shownAgent).map(([key, value]) => (
          <div className="sum-row" key={key}>
            <span className="sum-key">{key}</span>
            <span className="sum-val" title={String(value)}>
              {value}
            </span>
          </div>
        ))}
      </div>
      <div className="agent-feed" id="agentFeed" ref={feedRef}>
        {!feed.length && (
          <div className="agent-hint">{emptyFeedText(s.remote.feedStatus)}</div>
        )}
        {feed.map((event, index) => {
          const role = event.role || 'raw';
          return (
            <div className={`feed-item ${role}`} key={`${index}-${event.ts || ''}`}>
              <span className={`feed-role ${role}`}>{ROLE_LABEL[role] || role}</span>
              <div className={`feed-text${role === 'tool' ? ' tool' : ''}`}>
                {String(event.text || '').slice(0, 2000)}
              </div>
            </div>
          );
        })}
      </div>
      <div className="sftp-status" id="agentStatus">
        {s.remote.feedStatus || '—'}
      </div>
    </aside>
  );
}
