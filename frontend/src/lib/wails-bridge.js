/**
 * Wails 适配层：把现有前端的 HTTP 调用桥接到 Go 后端。
 *
 * 现有 Electron 版的前端到处用 `fetch('/api/xxx')`，
 * 迁移到 Wails 时最省事的做法是**保留这些调用不变**，
 * 在底层把 fetch 拦截下来转成 Go 方法调用。
 *
 * 这样 32 个组件、13 个对话框一行都不用改。
 */

/* Go 后端暴露的对象（Wails 注入到 window.go.main.App） */
function app() {
  const a = typeof window !== 'undefined' ? window.go && window.go.main && window.go.main.App : null;
  if (!a) {
    throw new Error('Wails 后端未就绪（window.go.main.App 不存在）');
  }
  return a;
}

/**
 * 路由表：把 URL 映射到 Go 方法。
 *
 * 每项是 (payload) => Promise<any>，payload 是请求体解析后的对象。
 * GET 请求的查询参数会被合并进 payload。
 */
const ROUTES = {
  /* ---------- 会话管理 ---------- */
  'GET /api/sessions': () => app().ListSessions(),
  'POST /api/sessions': (p) => app().SaveSession(p),
  'DELETE /api/sessions': (p) => app().DeleteSession(p.id),
  'POST /api/sessions/reorder': (p) => app().ReorderSessions(p),
  'POST /api/folders': (p) => app().SaveFolder(p),
  'DELETE /api/folders': (p) => app().DeleteFolder(p.id),

  /* ---------- 设置 ---------- */
  'GET /api/settings': () => app().GetSettings(),
  'POST /api/settings': (p) => app().SetSettings(p),

  /* ---------- 窗格 ---------- */
  'GET /api/panes': () => app().ListPanes(),
  'POST /api/panes': (p) => app().CreatePane(p),
  'DELETE /api/panes': (p) => app().ClosePane(p.id),
  'POST /api/panes/resize': (p) => app().ResizePane(p),
  'POST /api/panes/write': (p) => app().WritePane(p),

  /* ---------- SFTP ---------- */
  'GET /api/sftp/list': (p) => app().SftpList(p.paneId, p.path),
  'POST /api/sftp/mkdir': (p) => app().SftpMkdir(p.paneId, p.path),
  'POST /api/sftp/rename': (p) => app().SftpRename(p.paneId, p.from, p.to),
  'POST /api/sftp/delete': (p) => app().SftpDelete(p.paneId, p.path),
  'POST /api/sftp/upload': (p) => app().SftpUpload(p),
  'POST /api/sftp/download': (p) => app().SftpDownload(p),

  /* ---------- agent 监控 ---------- */
  'GET /api/agents': () => app().ListAgents(),
  'GET /api/agents/live': (p) => app().ListLiveAgents(p.host),
  /* 所有已保存主机的 agent 状态汇总（前端每 6 秒拉一次） */
  'GET /api/agents/fleet': () => app().ListFleetAgents(),
  'POST /api/agents/scan': (p) => app().ScanAgents(p.host),
  'POST /api/agents/send': (p) => app().SendToAgent(p),
  'POST /api/agents/stop': (p) => app().StopAgent(p),

  /* ---------- hermes 诊断 ---------- */
  'GET /api/hermes': (p) => app().ProbeHermes(p.host),

  /* ---------- 主机密钥 ---------- */
  'GET /api/known-hosts': () => app().ListKnownHosts(),
  'DELETE /api/known-hosts': (p) => app().DeleteKnownHost(p.host),

  /* ---------- 剪贴板 ---------- */
  'POST /api/clipboard/write': (p) => app().WriteClipboard(p.text),
  'GET /api/clipboard/read': () => app().ReadClipboard(),
};

/** 把 URL + 查询参数 + 请求体解析成 payload */
function buildPayload(url, init) {
  const u = new URL(url, 'http://localhost');
  const payload = {};

  // 查询参数
  for (const [k, v] of u.searchParams) payload[k] = v;

  // 请求体
  if (init && init.body) {
    try {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
      if (body && typeof body === 'object') Object.assign(payload, body);
    } catch {
      // 不是 JSON，忽略
    }
  }

  return { path: u.pathname, payload };
}

/**
 * 替换全局 fetch，把 /api/* 的请求转给 Go。
 *
 * 其它 URL（比如资源文件）仍然走原生 fetch。
 */
export function installWailsBridge() {
  if (typeof window === 'undefined') return;
  if (window.__mysshBridgeInstalled) return;
  window.__mysshBridgeInstalled = true;

  const nativeFetch = window.fetch.bind(window);

  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input && input.url;
    if (!url || !url.includes('/api/')) {
      return nativeFetch(input, init);
    }

    const method = (init.method || 'GET').toUpperCase();
    const { path, payload } = buildPayload(url, init);
    const key = `${method} ${path}`;
    const handler = ROUTES[key];

    if (!handler) {
      // 没有映射的路由：返回 404 而不是崩掉，方便定位漏掉的接口
      console.warn(`[wails-bridge] 未实现的路由: ${key}`);
      return new Response(JSON.stringify({ error: `接口未实现: ${key}` }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    try {
      const result = await handler(payload);
      return new Response(JSON.stringify(result === undefined ? null : result), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: String(err && err.message ? err.message : err) }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  };

  /*
   * 兼容 Electron 版的 window.__mysshWindow（窗口控制）。
   *
   * 现有组件用 api.minimize() / api.close() / api.toggleMaximize()，
   * Wails 里对应 runtime.WindowMinimise / WindowClose / WindowToggleMaximise。
   */
  if (!window.__mysshWindow) {
    const rt = window.runtime || {};
    window.__mysshWindow = {
      minimize: () => (rt.WindowMinimise ? rt.WindowMinimise() : undefined),
      close: () => (rt.Quit ? rt.Quit() : undefined),
      toggleMaximize: () => (rt.WindowToggleMaximise ? rt.WindowToggleMaximise() : undefined),
      maximize: () => (rt.WindowMaximise ? rt.WindowMaximise() : undefined),
      unmaximize: () => (rt.WindowUnmaximise ? rt.WindowUnmaximise() : undefined),
      isMaximized: () => Promise.resolve(false),
      state: () => Promise.resolve({ maximized: false, fullscreen: false }),
      onChange: () => () => {},
      active: true,
    };
  }
}

/**
 * 终端数据流：Go 通过 Wails 事件推送，这里转成回调。
 * 现有代码用 WebSocket 收终端输出，迁移后改成事件订阅。
 */
export function onTerminalData(paneId, callback) {
  if (!window.runtime || !window.runtime.EventsOn) return () => {};
  return window.runtime.EventsOn(`terminal:${paneId}`, (payload) => {
    try {
      const { b64 } = typeof payload === 'string' ? JSON.parse(payload) : payload;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      callback(bytes);
    } catch (err) {
      console.error('[wails-bridge] 终端数据解码失败', err);
    }
  });
}

/** 终端关闭事件 */
export function onTerminalClosed(paneId, callback) {
  if (!window.runtime || !window.runtime.EventsOn) return () => {};
  return window.runtime.EventsOn(`terminal-closed:${paneId}`, callback);
}

/** agent 状态变化事件 */
export function onAgentState(callback) {
  if (!window.runtime || !window.runtime.EventsOn) return () => {};
  return window.runtime.EventsOn('agent-state', callback);
}
