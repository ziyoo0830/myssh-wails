/**
 * WebSocket 兼容层：把 Wails 的事件通道伪装成 WebSocket。
 *
 * 现有 terminal.js 用 WebSocket 和 Electron 版后端通信，协议是：
 *
 *   客户端 → 服务端：
 *     { type: 'create', config, cols, rows }  新建会话
 *     { type: 'attach', paneId }              重连已有会话
 *     { type: 'input', data }                 键盘输入
 *     { type: 'resize', cols, rows }          调整大小
 *     { type: 'close' }                       关闭
 *
 *   服务端 → 客户端：
 *     { type: 'status', state, host, ... }    连接状态
 *     { type: 'shell-open' }                  shell 就绪
 *     { type: 'data', b64 }                   终端输出（base64）
 *     { type: 'error', message }              错误
 *     { type: 'closed', reason }              会话结束
 *     { type: 'hostkey', ... }                主机密钥提示
 *     { type: 'log', enabled, path }          日志状态
 *
 * 这一层把上述协议映射到 Go 后端的 App 方法 + Wails 事件，
 * terminal.js 一行都不用改。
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

    /* 当前绑定的窗格 id（create/attach 后才知道） */
    this.paneId = '';

    /* 取消订阅的函数 */
    this._unsubs = [];

    /*
     * 下一个 tick 再触发 onopen，让调用方先挂好回调。
     * 真实 WebSocket 是异步连上的，这里保持同样语义。
     */
    setTimeout(() => this._open(), 0);
  }

  _open() {
    if (this.readyState !== CONNECTING) return;
    this.readyState = OPEN;
    if (this.onopen) this.onopen();
  }

  /*
   * 把一条服务端消息推给前端。
   *
   * 这里直接传对象，不再 JSON.stringify：
   * 原来 _emit 序列化一次、terminal.onMessage 立刻 JSON.parse 解回来，
   * 同一条数据白走了一整轮 encode+decode。32 KB 的终端输出实测往返
   * 约 0.3~0.5 ms，高速输出时是纯粹的浪费。
   *
   * onmessage 的 data 现在可能是对象也可能是字符串（保持向后兼容），
   * 消费方在 terminal.onMessage 里判断类型。
   */
  _emit(obj) {
    if (this.readyState !== OPEN && this.readyState !== CLOSING) return;
    if (this.onmessage) this.onmessage({ data: obj });
  }

  /* 订阅某个窗格的事件 */
  _subscribe(paneId) {
    if (!window.runtime || !window.runtime.EventsOn) return;
    if (!paneId) return;

    // 终端输出
    this._unsubs.push(
      window.runtime.EventsOn(`terminal:${paneId}`, (payload) => {
        let b64 = '';
        let seq;
        let replay;
        try {
          const obj = typeof payload === 'string' ? JSON.parse(payload) : payload;
          b64 = obj && obj.b64 ? obj.b64 : '';
          /*
           * seq / replay 必须原样转发。
           * 前端看到 replay:true 会先 term.reset() 再写，
           * 少了这个标记重放内容会追加到旧画面上 —— 就是刷屏。
           */
          seq = obj && obj.seq;
          replay = obj && obj.replay;
        } catch {
          b64 = typeof payload === 'string' ? payload : '';
        }
        if (!b64) return;
        const msg = { type: 'data', b64 };
        if (seq !== undefined) msg.seq = seq;
        if (replay) msg.replay = true;
        this._emit(msg);
      })
    );

    // 会话结束
    this._unsubs.push(
      window.runtime.EventsOn(`terminal-closed:${paneId}`, (reason) => {
        this._emit({ type: 'closed', reason: reason || '远程会话已结束' });
        this._emitClose(reason || '远程会话已结束');
      })
    );

    // 连接状态变化（含 hostkey 事件）
    this._unsubs.push(
      window.runtime.EventsOn('pane-status', (payload) => {
        let obj = payload;
        try {
          obj = typeof payload === 'string' ? JSON.parse(payload) : payload;
        } catch {
          return;
        }
        if (!obj || obj.paneId !== paneId) return;

        if (obj.type === 'hostkey' && obj.hostKey) {
          this._emit({ type: 'hostkey', ...obj.hostKey });
          return;
        }
        if (obj.status) {
          this._emit({ type: 'status', state: obj.status, message: obj.message });
          if (obj.status === 'connected') this._emit({ type: 'shell-open' });
        }
        if (obj.type === 'error' && obj.message) {
          this._emit({ type: 'error', message: obj.message });
        }
      })
    );
  }

  _emitClose(reason) {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this._cleanup();
    if (this.onclose) this.onclose({ reason, code: 1000 });
  }

  _cleanup() {
    for (const unsub of this._unsubs) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this._unsubs = [];
  }

  /* 把消息转给 Go 后端 */
  send(data) {
    if (this.readyState !== OPEN) return;

    let msg;
    try {
      msg = typeof data === 'string' ? JSON.parse(data) : data;
    } catch {
      return;
    }

    const app = window.go && window.go.main && window.go.main.App;
    if (!app) {
      this._emit({ type: 'error', message: '后端未就绪' });
      return;
    }

    switch (msg.type) {
      /*
       * 新建会话：配置在 msg.config 里，服务端返回一个 paneId。
       * 我们的做法是前端自己生成 id，然后调 CreatePane 并订阅事件。
       */
      case 'create':
        this._handleCreate(app, msg);
        break;

      /* 重连已有会话 */
      case 'attach':
        this.paneId = msg.paneId || this.paneId;
        this._subscribe(this.paneId);
        /*
         * 让后端重放历史缓冲（带 replay:true）。
         * 后端不存在这个窗格时返回 ok:false，前端会走 create 分支。
         */
        app
          .AttachPane({ paneId: this.paneId })
          .then((res) => {
            if (!res || res.ok === false) {
              this._emit({ type: 'error', message: '窗格不存在，请重新连接' });
              return;
            }
            /*
             * 同样要回 type:'pane'，前端靠它确认 paneId 和标题。
             * 对应 Electron 版 attach() 里的 paneInfo 消息。
             */
            this._emit({
              type: 'pane',
              paneId: this.paneId,
              title: res.title,
              status: res.status,
              createdAt: Date.now(),
            });
            if (res.status === 'connected') {
              this._emit({ type: 'shell-open' });
            }
          })
          .catch((err) => {
            this._emit({ type: 'error', message: err && err.message ? err.message : String(err) });
          });
        break;

      case 'input':
        if (!this.paneId) return;
        app.WritePane({ id: this.paneId, data: msg.data }).catch(() => {});
        break;

      /*
       * input-b64：ZMODEM 协议数据走这里。
       *
       * 二进制字节没法直接塞进 JSON 字符串（会遇到编码问题），
       * 所以 terminal.js 的 sendRaw() 用 base64 发过来，这里解码回字节。
       * 少了这个分支，sz/rz 的所有握手包都会被丢掉 —— 表现就是
       * 远端一直发 "CCCCCCCC" 重试、**B0 头漏到屏幕上、终端卡死。
       */
      case 'input-b64': {
        if (!this.paneId || !msg.b64) return;
        let bin = '';
        try {
          bin = atob(msg.b64);
        } catch {
          return;
        }
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        app.WritePaneBytes({ id: this.paneId, bytes: Array.from(bytes) }).catch(() => {});
        break;
      }

      case 'resize':
        if (!this.paneId) return;
        app.ResizePane({ id: this.paneId, cols: msg.cols, rows: msg.rows }).catch(() => {});
        break;

      case 'close':
        if (this.paneId) app.ClosePane(this.paneId).catch(() => {});
        this._emitClose('主动关闭');
        break;

      /* 保活型会话的启动命令（tmux attach 之类） */
      case 'start-command':
        if (!this.paneId) return;
        app.WritePane({ id: this.paneId, data: msg.command + '\r' }).catch(() => {});
        break;

      case 'log':
        if (!this.paneId) return;
        app.SetPaneLogging({ id: this.paneId, enabled: msg.enabled }).catch(() => {});
        break;

      default:
        break;
    }
  }

  /* 处理 create：生成 paneId，建窗格，订阅事件 */
  _handleCreate(app, msg) {
    const cfg = msg.config || {};
    const paneId =
      cfg.paneId || cfg.id || `pane_${Math.random().toString(16).slice(2, 10)}`;
    this.paneId = paneId;

    /*
     * 必须先回一条 type:'pane'，前端才知道窗格 id。
     *
     * 对应 Electron 版 server/pane-manager.js 的 paneInfo()：
     *   ws.send(JSON.stringify({type:'pane', paneId, title, host, port, ...}))
     *
     * 前端 handlePane() 会把 msg.paneId 存进 this.paneId，
     * 之后的 input / resize 都靠它。不发这条，输入全都会丢。
     */
    this._emit({
      type: 'pane',
      paneId,
      title: cfg.name || `${cfg.username}@${cfg.host}`,
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      status: 'connecting',
      createdAt: Date.now(),
      config: {
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        term: cfg.term || 'xterm-256color',
      },
    });

    /* 先发 status 让前端知道在连 */
    this._emit({
      type: 'status',
      state: 'connecting',
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
    });

    /* 订阅事件（必须在 CreatePane 之前，避免漏掉早期输出） */
    this._subscribe(paneId);

    app
      .CreatePane({
        id: paneId,
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        term: cfg.term,
        cols: msg.cols,
        rows: msg.rows,
        name: cfg.name,
        startCommand: cfg.startCommand,
        logging: cfg.logging,
        auth: cfg.auth || {},
      })
      .then((res) => {
        if (res && res.error) {
          this._emit({ type: 'error', message: res.error });
        }
      })
      .catch((err) => {
        const message = err && err.message ? err.message : String(err);
        this._emit({ type: 'error', message });
        this._emitClose(message);
      });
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
 * 只拦截 /ws/ 开头的路径，其它（比如原生 SSE）放行。
 */
export function installSocketShim() {
  if (typeof window === 'undefined') return;
  if (window.__mysshSocketShim) return;
  window.__mysshSocketShim = true;

  const Native = window.WebSocket;

  window.WebSocket = function (url, protocols) {
    if (typeof url === 'string' && url.includes('/ws/')) {
      return new WailsSocket(url);
    }
    return new Native(url, protocols);
  };

  window.WebSocket.CONNECTING = CONNECTING;
  window.WebSocket.OPEN = OPEN;
  window.WebSocket.CLOSING = CLOSING;
  window.WebSocket.CLOSED = CLOSED;
}
