import { getState, setState, toast } from '../store.js';

/**
 * Remote agent monitoring for the React UI.
 *
 * The server exposes one `/ws/agents` socket per watched machine.  This module
 * owns that socket, the 3 second feed poll for the selected agent, and mirrors
 * everything the sidebar/detail panel needs into `store.remote`.
 */

export const REMOTE_STATUS_LABEL = {
  working: '工作中',
  idle: '空闲',
  blocked: '等待输入',
  stopped: '已结束',
  done: '完成',
};

export function timeAgo(ts, now = Date.now()) {
  if (!ts) return '—';
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86400)} 天前`;
}

function agentsUrl() {
  const location = typeof window !== 'undefined' ? window.location : null;
  const proto = location && location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = location && location.host ? location.host : 'localhost';
  return `${proto}//${host}/ws/agents`;
}

function updateRemote(patch) {
  setState((state) => ({
    ...state,
    remote: { ...state.remote, ...patch },
  }));
}

export class RemoteAgentManager {
  constructor() {
    this.ws = null;
    this.machineId = null;
    this.watching = false;
    this.agents = [];
    this.machine = null;
    this.selectedId = null;
    this.feed = [];
    this.feedStatus = '';
    this.feedTimer = null;
    this.feedRequestedAt = 0;
  }

  /** Select the saved session shown in the toolbar without connecting. */
  selectMachine(machineId) {
    const id = machineId || null;
    if (this.ws || this.watching) this.stop();
    else this.clearFeedTimer();

    this.machineId = id;
    this.agents = [];
    this.machine = null;
    this.selectedId = null;
    this.feed = [];
    this.feedStatus = '';

    const state = getState();
    const sessions = (state.data && state.data.sessions) || [];
    const machine = id ? sessions.find((item) => item.id === id) : null;
    let hint = '选择一台 SSH 机器并点击“监控”。';
    if (!sessions.length) hint = '会话管理器中还没有 SSH 机器，请先新建一个会话。';
    else if (machine) hint = '点击“监控”连接该机器并扫描代理进程与会话。';

    updateRemote({
      machineId: id,
      watching: false,
      agents: [],
      machine: null,
      hint,
      selectedId: null,
      feed: [],
      feedStatus: '',
    });
  }

  /** Connect to `machine` (a saved session from store.data.sessions). */
  start(machine) {
    if (typeof machine === 'string') {
      const sessions = (getState().data && getState().data.sessions) || [];
      machine = sessions.find((item) => item.id === machine);
    }
    if (!machine || !machine.id) {
      toast('请选择要监控的 SSH 机器');
      return;
    }
    if (typeof WebSocket === 'undefined') {
      this.machineId = machine.id;
      updateRemote({
        machineId: machine.id,
        watching: false,
        hint: '当前浏览器不支持 WebSocket。',
      });
      toast('当前浏览器不支持 WebSocket');
      return;
    }

    this.stop();
    this.machineId = machine.id;
    this.watching = true;
    this.agents = [];
    this.machine = {
      host: machine.host,
      port: machine.port,
      sessionId: machine.id,
    };
    this.selectedId = null;
    this.feed = [];
    this.feedStatus = '';

    const hint = `正在连接 ${machine.host}:${machine.port}…`;
    updateRemote({
      machineId: machine.id,
      watching: true,
      agents: [],
      machine: this.machine,
      hint,
      selectedId: null,
      feed: [],
      feedStatus: '',
    });

    let ws;
    try {
      ws = new WebSocket(agentsUrl());
    } catch (err) {
      this.watching = false;
      const message = err && err.message ? err.message : String(err);
      updateRemote({ watching: false, hint: '监控失败：' + message });
      toast('代理监控：' + message);
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      try {
        ws.send(
          JSON.stringify({
            type: 'watch',
            sessionId: machine.id,
            config: {
              host: machine.host,
              port: machine.port,
              username: machine.username,
              auth: machine.auth || { method: 'password', password: '' },
              acceptNewHostKey: Boolean(machine.acceptNewHostKey),
            },
          })
        );
      } catch {
        /* the close handler will surface the failure */
      }
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message && typeof message.type === 'string') this.onMessage(message, ws);
    };

    ws.onerror = () => {
      /* the close handler owns the user-visible state */
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.watching = false;
      this.clearFeedTimer();
      updateRemote({
        watching: false,
        hint: '与服务器的连接已关闭，可重新点击“监控”。',
      });
    };
  }

  stop() {
    this.clearFeedTimer();
    const ws = this.ws;
    this.ws = null;
    this.watching = false;
    this.agents = [];
    this.machine = null;
    this.selectedId = null;
    this.feed = [];
    this.feedStatus = '';

    if (ws) {
      try {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'stop' }));
      } catch {
        /* ignore */
      }
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }

    updateRemote({
      watching: false,
      agents: [],
      machine: null,
      hint: '已停止监控。',
      selectedId: null,
      feed: [],
      feedStatus: '',
    });
  }

  onMessage(message, ws) {
    if (this.ws !== ws) return;

    if (message.type === 'machine') {
      if (message.state === 'connecting') {
        updateRemote({ hint: `正在连接 ${message.host}:${message.port}…` });
      } else if (message.state === 'connected') {
        updateRemote({ hint: `已连接 ${message.host}，正在扫描代理…` });
      } else if (message.state === 'error') {
        const reason = message.message || '未知错误';
        this.watching = false;
        this.clearFeedTimer();
        updateRemote({ watching: false, hint: '监控失败：' + reason });
        toast('代理监控：' + reason);
        this.detachSocket(ws);
      } else if (message.state === 'closed') {
        this.watching = false;
        this.clearFeedTimer();
        updateRemote({ watching: false, hint: '机器连接已断开。' });
        this.detachSocket(ws);
      }
      return;
    }

    if (message.type === 'agents') {
      this.agents = Array.isArray(message.agents) ? message.agents : [];
      this.machine = message.machine || this.machine;
      const host =
        (message.machine && message.machine.host) ||
        (this.machine && this.machine.host) ||
        '';
      updateRemote({
        agents: this.agents,
        machine: this.machine,
        hint: `${host} 上发现 ${this.agents.length} 个代理 · 每 6 秒刷新`,
      });
      if (this.selectedId) {
        const agent = this.agents.find((item) => item.id === this.selectedId);
        if (agent) {
          this.requestFeed(agent);
          if (agent.sessionPath) this.startFeedTimer();
        }
      }
      return;
    }

    if (message.type === 'feed') {
      if (!this.selectedId || message.agentId !== this.selectedId) return;
      if (!message.ok) {
        const status = '活动读取失败：' + (message.error || '未知错误');
        this.feedStatus = status;
        updateRemote({ feedStatus: status });
        return;
      }
      this.feed = Array.isArray(message.events) ? message.events : [];
      this.feedStatus = `${this.feed.length} 条活动 · ${new Date().toLocaleTimeString('zh-CN', {
        hour12: false,
      })}`;
      updateRemote({ feed: this.feed, feedStatus: this.feedStatus });
      return;
    }

    if (message.type === 'hostkey' && message.action === 'added') {
      toast(`已记录主机密钥 ${message.id}`);
    }
  }

  /** Select an agent, open the detail panel, and start the feed poll. */
  select(agentId) {
    const agent = this.agents.find((item) => item.id === agentId);
    if (!agent) return;

    this.selectedId = agentId;
    this.feed = [];
    this.feedRequestedAt = 0;
    const status = agent.sessionPath
      ? '读取 ' + agent.sessionPath
      : '该代理没有可读的会话文件';
    this.feedStatus = status;
    updateRemote({ selectedId: agentId, feed: [], feedStatus: status });

    this.clearFeedTimer();
    this.requestFeed(agent);
    if (!agent.sessionPath) return;
    this.startFeedTimer();
  }

  startFeedTimer() {
    if (this.feedTimer) return;
    this.feedTimer = setInterval(() => {
      const current = this.agents.find((item) => item.id === this.selectedId);
      if (current) this.requestFeed(current);
    }, 3000);
  }

  closeSelection() {
    this.clearFeedTimer();
    this.selectedId = null;
    this.feed = [];
    this.feedStatus = '';
    updateRemote({ selectedId: null, feed: [], feedStatus: '' });
  }

  requestFeed(agent, lines = 120) {
    if (!agent) return false;
    if (!agent.sessionPath) {
      const status = '该代理没有可读的会话文件';
      if (this.feedStatus !== status) {
        this.feedStatus = status;
        updateRemote({ feedStatus: status });
      }
      return false;
    }
    if (!this.ws || this.ws.readyState !== 1) return false;

    const now = Date.now();
    if (now - this.feedRequestedAt < 800) return false;
    this.feedRequestedAt = now;

    try {
      this.ws.send(
        JSON.stringify({
          type: 'feed',
          agentId: agent.id,
          path: agent.sessionPath,
          kind: agent.kind,
          lines,
        })
      );
      return true;
    } catch {
      return false;
    }
  }

  clearFeedTimer() {
    if (this.feedTimer) clearInterval(this.feedTimer);
    this.feedTimer = null;
  }

  detachSocket(ws) {
    if (this.ws === ws) this.ws = null;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
}

export const remoteAgents = new RemoteAgentManager();

export default remoteAgents;
