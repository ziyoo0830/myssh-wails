import React, { useEffect, useRef } from 'react';
import { useApp, toast } from '../store.js';
import {
  REMOTE_STATUS_LABEL,
  remoteAgents,
  timeAgo,
} from '../lib/remote-agents.js';
import '../sidebar.css';

function machineText(machine) {
  return `${machine.name || machine.host} · ${machine.host}:${machine.port}`;
}

export default function AgentCenter() {
  const s = useApp();
  const sessions = s.data.sessions || [];
  const machineId = s.remote.machineId || '';
  const watching = Boolean(s.remote.watching);
  const agents = s.remote.agents || [];
  const autoSelected = useRef(false);

  // Pick the first saved machine once the session list has loaded.
  useEffect(() => {
    if (!sessions.length) {
      autoSelected.current = false;
      if (machineId) remoteAgents.selectMachine('');
      return;
    }
    const exists = sessions.some((machine) => machine.id === machineId);
    if (!autoSelected.current) {
      autoSelected.current = true;
      if (!machineId || !exists) remoteAgents.selectMachine(sessions[0].id);
      return;
    }
    if (machineId && !exists) {
      remoteAgents.selectMachine(sessions[0].id);
    }
  }, [sessions, machineId]);

  const startOrStop = () => {
    if (watching) {
      remoteAgents.stop();
      return;
    }
    const select =
      typeof document !== 'undefined' ? document.getElementById('agentMachine') : null;
    const chosenId = select ? select.value : machineId;
    const machine = sessions.find((item) => item.id === chosenId);
    if (!machine) {
      toast('请选择要监控的 SSH 机器');
      return;
    }
    remoteAgents.start(machine);
  };

  const noMachines = sessions.length === 0;
  const hint = noMachines
    ? '会话管理器中还没有 SSH 机器，请先新建一个会话。'
    : s.remote.hint ||
      (machineId
        ? '点击“监控”连接该机器并扫描代理进程与会话。'
        : '选择一台 SSH 机器并点击“监控”。');
  const scanned = String(s.remote.hint || '').includes('上发现');

  return (
    <div id="agentPanel">
      <div className="agent-toolbar">
        <select
          id="agentMachine"
          value={machineId}
          disabled={watching}
          title="选择要监控的 SSH 机器"
          onChange={(event) => remoteAgents.selectMachine(event.target.value)}
        >
          <option value="">（选择机器）</option>
          {sessions.map((machine) => (
            <option key={machine.id} value={machine.id}>
              {machineText(machine)}
            </option>
          ))}
        </select>
        <button
          id="agentWatch"
          className={`btn small${watching ? ' primary' : ''}`}
          aria-pressed={watching}
          onClick={startOrStop}
        >
          {watching ? '停止' : '监控'}
        </button>
      </div>
      <div className="agent-hint" id="agentHint">
        {hint}
      </div>
      <div className="agent-section">
        <span className="agent-section-label">远程代理</span>
        <span className="agent-section-count">{agents.length}</span>
      </div>
      <div className="agent-list" id="agentList">
        {!agents.length && watching && (
          <div className="agent-hint">
            {scanned
              ? '没有发现代理。可以尝试在远端终端里启动 Claude Code、Codex 或 DSH。'
              : '正在扫描代理…'}
          </div>
        )}
        {agents.map((agent) => {
          const status = agent.status || 'idle';
          return (
            <div
              key={agent.id}
              className={`agent-card${s.remote.selectedId === agent.id ? ' selected' : ''}`}
              data-id={agent.id}
              data-status={status}
              onClick={() => remoteAgents.select(agent.id)}
              title={agent.label || agent.id}
            >
              <span className={`agent-dot ${status}`} />
              <div className="agent-main">
                <div className="agent-title">
                  <span>{agent.label || agent.kind || 'Agent'}</span>
                  <span className={`agent-status ${status}`}>
                    {REMOTE_STATUS_LABEL[status] || status}
                  </span>
                </div>
                <div className="agent-meta">
                  {`${agent.cwd || '工作目录未知'}${agent.pid ? ' · PID ' + agent.pid : ''}`}
                </div>
                <div className="agent-cmd">{agent.command || agent.sessionPath || ''}</div>
              </div>
              <span className="agent-time">{timeAgo(agent.lastActivity)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
