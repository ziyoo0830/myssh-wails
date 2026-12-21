/**
 * WebSocket 兼容层：把 Wails 的事件通道伪装成 WebSocket。
 *
 * 现有 terminal.js 用 WebSocket 收终端输出，迁移到 Wails 后
 * 没有 WebSocket 可用（Wails 走的是 window.runtime.EventsOn）。
 *
 * 这个类实现 WebSocket 的最小接口（onopen / onmessage / onclose /
 * onerror / send / close / readyState），把底层的 Go 事件转成
 * onmessage 回调。这样 terminal.js 一行都不用改。
 */

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

export class WailsSocket {
  constructor(url) {
    this.url = url;
    this.readyState = CONNECTING;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;

    // 从 URL 里提取 paneId：/ws/pane?pane=<id>
    this.paneId = '';
    try {
      const u = new URL(url, 'http://localhost');
      this.paneId = u.searchParams.get('pane') || u.searchParams.get('paneId') || '';
    } catch {
      /* ignore */
    }

    // 下一个 tick 再触发 onopen，让调用方先挂好回调
    setTimeout(() => this._open(), 0);
  }

  _open() {
    if (this.readyState !== CONNECTING) return;
    this.readyState = OPEN;

    // 订阅 Go 推来的终端数据
    if (window.runtime && window.runtime.EventsOn && this.paneId) {
      this._unsubData = window.runtime.EventsOn(`terminal:${this.paneId}`, (payload) => {
        if (this.readyState !== OPEN) return;
        if (this.onmessage) {
          this.onmessage({ data: payload });
        }
      });

      this._unsubClose = window.runtime.EventsOn(`terminal-closed:${this.paneId}`, (reason) => {
        this._emitClose(reason || '连接已关闭');
      });
    }

    if (this.onopen) this.onopen();
  }

  _emitClose(reason) {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this._cleanup();
    if (this.onclose) this.onclose({ reason, code: 1000 });
  }

  _cleanup() {
    if (typeof this._unsubData === 'function') {
      try {
        this._unsubData();
      } catch {
        /* ignore */
      }
      this._unsubData = null;
    }
    if (typeof this._unsubClose === 'function') {
      try {
        this._unsubClose();
      } catch {
        /* ignore */
      }
      this._unsubClose = null;
    }
  }

  send(data) {
    if (this.readyState !== OPEN) return;

    let msg;
    try {
      msg = typeof data === 'string' ? JSON.parse(data) : data;
    } catch {
      return;
    }

    const app = window.go && window.go.main && window.go.main.App;
    if (!app) return;

    const paneId = msg.paneId || this.paneId;

    switch (msg.type) {
      case 'input':
        app.WritePane({ id: paneId, data: msg.data }).catch(() => {});
        break;
      case 'resize':
        app.ResizePane({ id: paneId, cols: msg.cols, rows: msg.rows }).catch(() => {});
        break;
      case 'close':
        app.ClosePane(paneId).catch(() => {});
        break;
      case 'agent-status':
        // 前端上报的 agent 状态：转给后端记录
        app.ReportAgentStatus({
          paneId,
          state: msg.state,
          kind: msg.kind,
          source: msg.source,
        }).catch(() => {});
        break;
      default:
        // 未知消息类型：静默忽略
        break;
    }
  }

  close() {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSING;
    this._emitClose('主动关闭');
  }
}

/**
 * 安装全局 WebSocket 替换。
 *
 * 必须在 terminal.js 之前调用。
 */
export function installSocketShim() {
  if (typeof window === 'undefined') return;
  if (window.__mysshSocketShim) return;
  window.__mysshSocketShim = true;

  const Native = window.WebSocket;

  window.WebSocket = function (url, protocols) {
    // 只拦截我们自己的 /ws/ 路径，其它放行给原生
    if (typeof url === 'string' && url.includes('/ws/')) {
      return new WailsSocket(url);
    }
    return new Native(url, protocols);
  };

  // 保留原生常量
  window.WebSocket.CONNECTING = CONNECTING;
  window.WebSocket.OPEN = OPEN;
  window.WebSocket.CLOSING = CLOSING;
  window.WebSocket.CLOSED = CLOSED;
}
