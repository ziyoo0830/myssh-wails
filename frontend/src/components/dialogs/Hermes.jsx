import React, { useCallback, useEffect, useRef, useState } from 'react';
import { activePane, bindPaneSession, closeDialog, splitPane, toast, useApp } from '../../store.js';
import DialogShell from './DialogShell.jsx';
import Icon from '../Icon.jsx';
import { createTracker, formatAgo, STATE_ICON, STATE_LABEL } from '../../lib/agent-state.js';

function formatUptime(seconds) {
  if (!seconds || seconds < 0) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

const EVENT_TEXT = {
  started: (name) => `hermes-${name} 开始干活`,
  finished: (name) => `hermes-${name} 干完了`,
  blocked: (name) => `hermes-${name} 在等你确认`,
  errored: (name) => `hermes-${name} 出错了`,
};

/** 系统通知：有权限就弹，没有就只靠面板里的「有更新」标记。 */
function notify(event, agent) {
  if (typeof window === 'undefined' || typeof window.Notification !== 'function') return;
  if (window.Notification.permission !== 'granted') return;
  const lastLine = String(agent.preview || '').split('\n').filter((l) => l.trim()).pop() || '';
  try {
    new window.Notification(`hermes-${agent.name}`, {
      body: `${STATE_LABEL[agent.state] || agent.state}${lastLine ? `\n${lastLine.slice(0, 80)}` : ''}`,
      silent: event === 'started',
    });
  } catch {
    /* ignore */
  }
}

/**
 * Hermes 工作区：列出这台主机上的 hermes / agentN，显示状态与最近输出，
 * 一键把某个 agent 拉到前台（在 tmux 里 attach，断开也不丢）。
 */
export default function HermesDialog({ dialog }) {
  const s = useApp();
  const pane = activePane();
  const host = (pane && pane.session && pane.session.host) || '';
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [unread, setUnread] = useState(() => new Set());
  const tracker = useRef(null);
  if (!tracker.current) tracker.current = createTracker();

  const close = () => closeDialog(dialog.id, true);

  const load = useCallback(async () => {
    if (!host) {
      setError('请先打开一个到这个主机的会话');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`/api/hermes?host=${encodeURIComponent(host)}`);
      // 接口可能返回非 JSON（例如桌面端后端没起来时的 503 文本），要给出可读的错误
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`接口返回异常（HTTP ${res.status}）：${text.slice(0, 80)}`);
      }
      if (!res.ok) throw new Error(json.error || '探测失败');

      const { agents, events } = tracker.current.update(json.agents || []);
      setData({ ...json, agents });

      if (events.length) {
        const marked = [];
        for (const event of events) {
          const agent = agents.find((a) => a.name === event.name) || { name: event.name, state: event.state };
          toast(EVENT_TEXT[event.kind] ? EVENT_TEXT[event.kind](event.name) : `${event.name}: ${event.state}`);
          if (event.kind !== 'started') {
            marked.push(event.name);
            notify(event.kind, agent);
          }
        }
        if (marked.length) {
          setUnread((prev) => {
            const merged = new Set(prev);
            marked.forEach((n) => merged.add(n));
            return merged;
          });
        }
      }
    } catch (err) {
      setError(err.message || '探测失败');
    } finally {
      setLoading(false);
    }
  }, [host]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
  }, [load]);

  const attach = (agent) => {
    if (!pane || !pane.session) return;
    const bin = `$HOME/.local/bin/${agent.name}`;
    const session = {
      ...pane.session,
      name: `hermes-${agent.name}`,
      startCommand:
        `tmux has-session -t hermes-${agent.name} 2>/dev/null || tmux new -d -s hermes-${agent.name} "${bin}"; ` +
        `tmux attach -t hermes-${agent.name}`,
    };
    setUnread((prev) => {
      const merged = new Set(prev);
      merged.delete(agent.name);
      return merged;
    });
    close();
    // 在当前标签页右侧开一个新窗格，而不是新标签页
    const created = splitPane(pane.id, 'row', { empty: true });
    if (!created) {
      toast('窗格数量已达上限');
      return;
    }
    bindPaneSession(created.id, session);
    toast(`正在右侧窗格接入 hermes-${agent.name}`);
  };

  const agents = (data && data.agents) || [];
  const busy = agents.filter((a) => a.state === 'working').length;
  const waiting = agents.filter((a) => a.state === 'blocked' || a.state === 'errored').length;

  return (
    <DialogShell
      title={`Hermes 工作区 · ${host || '未选择主机'}`}
      width={660}
      onClose={close}
      closeReason={true}
      onBackdrop={close}
      footer={
        <>
          <span className="hermes-summary">
            {agents.length ? `${agents.length} 个 agent · ${busy} 个在干活${waiting ? ` · ${waiting} 个等你` : ''}` : ''}
          </span>
          <button type="button" className="btn" onClick={load} disabled={loading}>
            {loading ? '刷新中…' : '刷新'}
          </button>
          <button type="button" className="btn primary" onClick={close}>
            关闭
          </button>
        </>
      }
    >
      {error && <div className="hermes-error">{error}</div>}
      {!error && !agents.length && !loading && (
        <div className="hermes-empty">没有发现 hermes / agentN 命令（远端 ~/.local/bin）</div>
      )}
      <ul className="hermes-list">
        {agents.map((agent) => (
          <li key={agent.name} className={`hermes-row ${agent.state}`}>
            <div className="hermes-head">
              <span className={`hermes-dot ${agent.state}`} aria-hidden="true" title={agent.reason || ''}>
                <Icon name={STATE_ICON[agent.state] || 'info'} />
              </span>
              <span className="hermes-name">{agent.name}</span>
              <span className={`hermes-state ${agent.state}`}>{STATE_LABEL[agent.state] || agent.state}</span>
              {agent.state === 'working' && <span className="hermes-pulse" aria-hidden="true" />}
              {agent.since ? <span className="hermes-up">{formatAgo(agent.elapsed)}</span> : null}
              {agent.uptimeSeconds ? <span className="hermes-up">· 运行 {formatUptime(agent.uptimeSeconds)}</span> : null}
              {unread.has(agent.name) && <span className="hermes-new">有更新</span>}
              <span className="hermes-actions">
                <button type="button" className="btn" onClick={() => attach(agent)}>
                  前台
                </button>
              </span>
            </div>
            {agent.preview && <pre className="hermes-preview">{agent.preview}</pre>}
          </li>
        ))}
      </ul>
    </DialogShell>
  );
}
