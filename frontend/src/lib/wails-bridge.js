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
    /*
     * PUT：整包替换会话数据。
     * persistSessions() 用的是 PUT，之前没接这条路由，
     * 导致改配色时弹「保存会话失败：HTTP 404」。
     */
    'PUT /api/sessions': (p) => app().ReplaceSessions(p),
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

  /* ---------- 主机密钥 ---------- */
  'GET /api/known-hosts': () => app().ListKnownHosts(),
  'DELETE /api/known-hosts': (p) => app().DeleteKnownHost(p.host),

  /* ---------- 剪贴板 ---------- */
    'POST /api/clipboard/write': (p) => app().WriteClipboard(p.text),
    'GET /api/clipboard/read': () => app().ReadClipboard(),

    /* ---------- 文件上传（Ctrl+V 粘贴文件） ---------- */
    'POST /api/files/pick': (p) => app().PickFiles(p),
    'POST /api/files/upload': (p) => app().UploadToPane(p),
    'GET /api/clipboard/files': () => app().ReadClipboardFiles(),
    'POST /api/files/save': (p) => app().SaveFileForZmodem(p),
    /* ---------- sz/rz 降级（服务器没装 lrzsz 时） ---------- */
    'POST /api/zmodem/detect': (p) => app().DetectLrzsz(p),
    'POST /api/zmodem/download': (p) => app().DownloadFileFromPane(p),
    'POST /api/zmodem/ls': (p) => app().ListRemoteFiles(p),
    /* ---------- 命令片段 ---------- */
    'GET /api/snippets': () => app().ListSnippets(),
    'POST /api/snippets': (p) => app().SaveSnippet(p),
    'DELETE /api/snippets': (p) => app().DeleteSnippet(p),
    'POST /api/snippets/run': (p) => app().RunSnippet(p),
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
 *
 * 解码路径的取舍（实测 32 KB 一块，Node 24 环境）：
 *   - charCodeAt 循环      553 us
 *   - Uint8Array.from     17.5 ms（每个元素调一次回调，慢 40 倍）
 *   - Buffer.from('binary') 267 us，但 WebView2 里没有 Buffer polyfill，不可用
 * 所以保持手写循环。这里能做的是：空数据提前返回、失败只影响当前这一块。
 */
export function onTerminalData(paneId, callback) {
  if (!window.runtime || !window.runtime.EventsOn) return () => {};
  return window.runtime.EventsOn(`terminal:${paneId}`, (payload) => {
    let b64;
    try {
      ({ b64 } = typeof payload === 'string' ? JSON.parse(payload) : payload);
    } catch (err) {
      console.error('[wails-bridge] 终端数据解析失败', err);
      return;
    }
    if (!b64) return;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    callback(bytes);
  });
}

/** 终端关闭事件 */
export function onTerminalClosed(paneId, callback) {
  if (!window.runtime || !window.runtime.EventsOn) return () => {};
  return window.runtime.EventsOn(`terminal-closed:${paneId}`, callback);
}
