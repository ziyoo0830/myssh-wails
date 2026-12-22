import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { CanvasAddon } from '@xterm/addon-canvas';
import { themeOf } from './themes.js';
import {
  getState,
  updateTab,
  toast,
  confirm as confirmDialog,
  hideContextMenu,
} from '../store.js';

const MAX_FONT = 40;
const MIN_FONT = 8;

/**
 * 默认回滚行数，按当前打开的窗格数递减。
 *
 * xterm 每行约 2–4 KB。实测下来：
 *   3500 行 ≈ 8–12 MB / 窗格（够翻十几屏历史）
 *   5000 行 ≈ 12–18 MB / 窗格
 *
 * 四个窗格都开 5000 行就是 50–70 MB 纯回滚缓冲。
 * 多窗格场景下每屏通常只回翻几屏，用不着那么长，
 * 所以按窗格数递减，把省下的给真正需要的地方。
 *
 * 用户可以在会话设置里显式指定 scrollback 覆盖这里。
 */
function defaultScrollback() {
  let panes = 1;
  try {
    const s = getState();
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    panes = (tab && tab.panes.length) || 1;
  } catch {
    /* store 还没准备好 */
  }
  if (panes <= 1) return 3500;
  if (panes === 2) return 2500;
  if (panes === 3) return 1800;
  return 1200;
}
const OSC_AUTHORITY_MS = 30000;

function base64FromBytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * 写剪贴板。
 *
 * 先试网页 API；它在 Electron 的 app:// 页面里常常因为「文档未聚焦」
 * （Document is not focused）被拒绝，所以失败时退回主进程的 IPC。
 * 右键的「复制」和「复制上下文」都走这里。
 */
async function writeClipboard(text) {
  const value = String(text == null ? '' : text);
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* 落到下面的 IPC 兜底 */
  }
  try {
    const bridge = typeof window !== 'undefined' ? window.__mysshClip : null;
    if (bridge && bridge.active && typeof bridge.write === 'function') {
      const res = await bridge.write(value);
      return Boolean(res && res.ok);
    }
  } catch {
    /* ignore */
  }
  return false;
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws/pane`;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * One xterm terminal bound to one server-side SSH pane.
 *
 * The component owns only the mount point and a little chrome (find bar,
 * ZMODEM bar); everything terminal-related is imperative and lives here.
 */
export class TerminalSession {
  constructor(tab, container, callbacks = {}) {
    const initial = tab || {};
    this.tab = initial;
    this.id = initial.id;
    this.session = { ...(initial.session || {}) };
    this.container = container;
    this.hostEl = container;
    this.callbacks = callbacks || {};

    this._updateTab = typeof callbacks.updateTab === 'function' ? callbacks.updateTab : updateTab;
    this._notify = typeof callbacks.toast === 'function' ? callbacks.toast : toast;
    this._confirmFn = typeof callbacks.confirm === 'function' ? callbacks.confirm : confirmDialog;

    this.status = 'idle';
    this.paneId = initial.paneId || null;
    this.ws = null;
    this.term = null;
    this.fitAddon = null;
    this.searchAddon = null;
    // canvas addon 的位图由 term.dispose() 释放，这里只断开引用
    this.canvasAddon = null;
    this.sentry = null;
    this.zsession = null;
    this.zmodemActive = false;
    /* ZMODEM 超时看门狗 + 最后一次收到数据的时刻 */
    this._zmodemWatchdog = null;
    this._zmodemLastActivity = 0;
    this.zmodem = initial.zmodem || null;
    this.Zmodem = null;
    /*
     * Bytes held back because they look like the start of a ZMODEM hex header
     * ("**" + ZDLE). zmodem.js forwards a header that arrives split across two
     * packets to the terminal before it can recognise it, which paints garbage
     * like "**B0100000063f694" on screen; we buffer those bytes and drop them
     * once the header is confirmed.
     */
    this._zhold = null;
    this._zholdTimer = null;
    /* 会话结束后短暂静默：远端 pty 会回显我们发过去的中止序列（CAN/BS），
       这段时间里只滤掉协议字节，正常输出照常显示。 */
    this._zmodemQuietUntil = 0;
    /* 进度走本地订阅，不经过全局 store —— 传输时不会让其它窗格跟着重渲染 */
    this._progressListeners = new Set();
    /* 同上：命令是否在跑也用本地订阅 */
    this._busyListeners = new Set();
    this._busy = false;
    this._busyTimer = null;

    this.decoder = new TextDecoder('utf-8');
    this.manualClose = false;
    this.disposed = false;
    this.lastSize = {
      cols: Number(initial.size && initial.size.cols) || 100,
      rows: Number(initial.size && initial.size.rows) || 30,
    };
    this.connectedAt = initial.connectedAt || 0;
    this.info = initial.info || null;
    this.logPath = initial.logPath || null;
    this.replayPending = false;
    /* 断线自动重连（只对带 startCommand 的保活会话生效） */
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this.findVisible = false;
    this.findQuery = '';

    this.detectTimer = null;
    /* done 状态保留 30 秒后自动转 idle 的定时器 */
    this._doneTimer = null;
    /* working → done 的防抖定时器（避免状态抖动） */
    this._doneSettle = null;
    this.fitTimer = null;
    this.ro = null;

    this.dynamicTitle = '';

    this.build();
  }

  /* ------------------------------------------------------------------ */
  /* setup                                                               */
  /* ------------------------------------------------------------------ */

  build() {
    if (!this.hostEl) throw new Error('终端容器不存在');
    this.hostEl.replaceChildren();

    const session = this.session;
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      // 统一用 JetBrains Mono，缺字体时回退到等宽字体
      fontFamily: '"JetBrains Mono", "Cascadia Mono", Consolas, "Courier New", monospace',
      fontSize: Number(session.fontSize) || 14,
      /*
       * 回滚行数。
       *
       * xterm 每行约占 2–4 KB（字符 + 属性 + 换行索引），
       * 5000 行 ≈ 10–20 MB / 窗格。开四个窗格就是 40–80 MB，
       * 这是渲染进程内存的大头之一。
       *
       * 策略：用户显式设了就照用；没设时按窗格数递减 ——
       * 单窗格给足（回看历史舒服），多窗格时压缩（省内存）。
       */
      scrollback: Number(session.scrollback) || defaultScrollback(),
      // TUI 皮肤下用绿字黑底，其它皮肤用会话自己的配色（默认 Traditional）
      theme: themeOf(this.schemeName()),
      allowProposedApi: true,
      macOptionIsMeta: true,
      rightClickSelectsWord: false,
      tabStopWidth: 8,
      smoothScrollDuration: 0,
      rescaleOverlappingGlyphs: true,
    });
    this.term = term;
    /*
     * Alt+数字 在终端里等价于 ESC 前缀（readline 会显示 (arg: n)），
     * 必须在 xterm 层拦掉：返回 false 表示不把这次按键发给远端。
     */
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;

      /*
       * Ctrl+C：有选中内容就复制，没选中就照常发中断信号（\x03）给远端。
       *
       * 这是终端里最符合直觉的做法 —— 用户选中文字后按 Ctrl+C，
       * 想的是"复制"，不是"中断"；没选中时才是想打断命令。
       *
       * Mac 上是 Cmd+C，也一并处理。
       */
      const isCopyChord =
        (event.ctrlKey && !event.shiftKey && !event.altKey && event.code === 'KeyC') ||
        (event.metaKey && !event.shiftKey && !event.altKey && event.code === 'KeyC');
      if (isCopyChord && this.term && this.term.hasSelection()) {
        event.preventDefault();
        event.stopPropagation();
        this.copySelection();
        return false; // 不把 \x03 发给远端
      }

      if (!event.altKey || event.ctrlKey || event.metaKey) return true;
      if (!/^Digit[1-9]$/.test(event.code)) return true;
      const index = Number(event.code.slice(5));
      if (typeof this.onAltDigit === 'function') this.onAltDigit(index);
      return false;
    });

    // Ctrl + 滚轮：调整当前终端字号并自动重排
    const wheelTarget = this.hostEl || term.element;
    if (wheelTarget) {
      wheelTarget.addEventListener(
        'wheel',
        (event) => {
          if (!event.ctrlKey) return;
          event.preventDefault();
          event.stopPropagation();
          const next = (Number(this.session.fontSize) || 14) + (event.deltaY < 0 ? 1 : -1);
          this.setFontSize(next);
          if (this._notify) this._notify(`字号 ${this.session.fontSize}px`);
        },
        { capture: true, passive: false }
      );
    }

    this.fitAddon = new FitAddon();
    this.searchAddon = new SearchAddon();
    term.loadAddon(this.fitAddon);
    term.loadAddon(this.searchAddon);
    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        try {
          window.open(uri, '_blank', 'noopener');
        } catch {
          /* ignore popup failures */
        }
      })
    );

    term.open(this.hostEl);

    /*
     * Canvas 渲染器。
     *
     * 默认的 DOM 渲染器为每个字符、每种样式创建真实的 DOM 节点 ——
     * 一个 200×50 的终端就是上万个元素，内存和重排开销都很大。
     * Canvas 把所有字符画在同一张位图上，DOM 节点数从"上万"降到"几个"。
     *
     * 必须在 term.open() 之后加载（open 会创建 DOM 结构），
     * 失败时静默回退到 DOM 渲染器 —— 某些环境拿不到 canvas context。
     */
    /*
     * 单进程模式下 canvas 会崩（它需要独立的 GPU 进程），
     * 那种情况强制退回 DOM 渲染器。
     */
    const noCanvas = Boolean(
      typeof window !== 'undefined' && window.__mysshFlags && window.__mysshFlags.noCanvas
    );
    if (noCanvas) {
      this.canvasAddon = null;
    } else {
      try {
        this.canvasAddon = new CanvasAddon();
        term.loadAddon(this.canvasAddon);
      } catch (err) {
        // 加载失败不影响终端可用性，只是继续用 DOM 渲染
        this.canvasAddon = null;
        if (typeof console !== 'undefined') {
          console.warn('[myssh] canvas 渲染器不可用，回退到 DOM：', err && err.message);
        }
      }
    }

    /*
     * OSC 52：远端程序（tmux、Neovim、htop 等）把文本写进本地剪贴板。
     *
     * 格式：OSC 52 ; <选择板> ; <base64> ST
     *   选择板 c = 系统剪贴板，p/s/0-7 是 X11 的各种选择板，一律当系统剪贴板处理
     *   base64 为空表示「读取请求」，这里不响应（避免远端读走本地剪贴板）
     *
     * 没有这个，tmux 里选中复制不出来是最高频的抱怨。
     */
    term.parser.registerOscHandler(52, (data) => {
      const parts = String(data || '').split(';');
      // 形如 "c;BASE64" 或 ";BASE64"（省略选择板时默认 c）
      if (parts.length < 2) return true;
      const b64 = parts.slice(1).join(';').trim();
      // 空内容 = 读取请求，忽略
      if (!b64) return true;
      try {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const text = new TextDecoder('utf-8').decode(bytes);
        if (text) {
          writeClipboard(text).then((ok) => {
            if (ok) this._notify(`已从远端复制 ${text.length} 个字符`);
          });
        }
      } catch {
        /* base64 坏了就忽略，不影响终端 */
      }
      return true;
    });

    this.installZmodem();

    term.onData((data) => {
      if (this.zsession) return;
      if (this.ws && this.ws.readyState === 1) this.send({ type: 'input', data });
    });

    term.onResize(({ cols, rows }) => {
      this.lastSize = { cols, rows };
      this._update({ size: this.lastSize });
      if (this.ws && this.ws.readyState === 1) this.send({ type: 'resize', cols, rows });
    });

    term.onTitleChange((title) => {
      if (title) this.dynamicTitle = title;
    });

    /*
     * 右键不在这里挂菜单：窗格的右键菜单由 TerminalPane 统一提供
     * （新建窗格 / 复制窗格 / SFTP / 复制 / 粘贴 / 关闭窗格）。
     * 这里只做一件事：保住已有选区。
     */
    const host = this.hostEl;
    if (host) {
      /*
       * 右键前先按住：浏览器默认会在 mousedown 时清掉当前选区，
       * 那样"先选中、再右键复制"就永远拿到空内容。
       * 在 mousedown 阶段拦掉右键的默认行为，选区就能保住。
       */
      host.addEventListener(
        'mousedown',
        (event) => {
          if (event.button === 2 && this.term && this.term.hasSelection()) {
            event.preventDefault();
          }
        },
        true
      );
      /*
       * 中键 = 粘贴选中的内容（X11 习惯）。
       * 有选中就用选区内容，没选中就退回剪贴板。
       */
      host.addEventListener('mouseup', (event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        if (this.term && this.term.hasSelection()) this.copyAndPaste();
        else this.smartPaste();
      });
    }

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => this.scheduleFit());
      try {
        this.ro.observe(this.hostEl);
      } catch {
        this.ro = null;
      }
    }
  }

  installZmodem() {
    const Z = typeof window !== 'undefined' ? window.Zmodem : null;
    this.Zmodem = Z;
    if (!Z || typeof Z.Sentry !== 'function') return;
    try {
      this.sentry = new Z.Sentry({
        // zmodem.js deliberately forwards the first ZRQINIT/ZRINIT header to
        // the terminal; suppress all ZMODEM traffic (including that header and
        // any "garbage" the session reports) so the screen stays clean.
        to_terminal: (octets) => this.zmodemToTerminal(octets),
        sender: (octets) => this.sendRaw(octets),
        on_detect: (detection) => this.onZmodemDetect(detection),
        on_retract: () => {
          this.zmodemActive = false;
          if (!this.zsession) this.setZmodem(false);
        },
      });
    } catch {
      this.sentry = null;
    }
  }

  /**
   * Terminal sink for the ZMODEM sentry.
   *
   * Inside an active session everything is protocol traffic and stays off the
   * screen. Outside one we still have to swallow the ZRINIT/ZRQINIT header,
   * because zmodem.js hands it to us before it has parsed it — the signature
   * is "**" followed by ZDLE (0x18), so any chunk carrying it is held back and
   * discarded when detection confirms. A short timer releases the buffer when
   * it turns out to be ordinary output.
   */
  zmodemToTerminal(octets) {
    if (this.zmodemActive) return;
    let bytes = octets instanceof Uint8Array ? Array.from(octets) : Array.from(octets || []);

    /*
     * 取消 ZMODEM 后远端 pty 会把我们发过去的 CAN/BS 序列原样回显，
     * 屏幕上就是一串方块乱码（出现在提示符前面）。
     *
     * 过滤窗口从 1500ms 延长到 3000ms：实测回显经常在 1.5 秒之后才到，
     * 窗口太短就漏过去了。
     */
    if (Date.now() < this._zmodemQuietUntil) {
      bytes = this.stripZmodemNoise(bytes);
    }
    if (bytes.length) this.writeBytes(bytes);
  }

  /** 旧的复杂判断逻辑，已废弃但保留以防回退 */
  zmodemToTerminalLegacy(octets) {
    if (this.zmodemActive) return;
    let bytes = octets instanceof Uint8Array ? Array.from(octets) : Array.from(octets || []);
    if (Date.now() >= this._zmodemQuietUntil) {
      if (bytes.length) this.writeBytes(bytes);
      return;
    }
    bytes = this.stripZmodemNoise(bytes);
    if (!bytes.length) return;
    const pending = this._zhold ? this._zhold.concat(bytes) : bytes;
    /*
     * 只在真的看到完整头时才扣数据。
     * 静默期内出现的 "**"+ZDLE 是残留协议字节，必须挡掉。
     */
    const hasFullHeader = (list) => {
      for (let i = 0; i + 2 < list.length; i += 1) {
        if (list[i] === 42 && list[i + 1] === 42 && list[i + 2] === 24) return true;
      }
      return false;
    };
    if (hasFullHeader(pending)) {
      this._zhold = pending;
      if (this._zholdTimer) clearTimeout(this._zholdTimer);
      this._zholdTimer = setTimeout(() => this.releaseZmodemHold(), 150);
      return;
    }
    /*
     * 块尾可能是被切开的头："**" 结尾，或者 "*"+ZDLE 结尾。
     * 这时只扣住尾部那几个字节，前面正常内容立刻输出，
     * 避免"整块延迟"造成的半截提示符。
     */
    const tailHold = (list) => {
      const n = list.length;
      if (n >= 2 && list[n - 2] === 42 && list[n - 1] === 42) return 2;
      if (n >= 2 && list[n - 1] === 24 && list[n - 2] === 42) return 2;
      return 0;
    };
    const holdN = tailHold(pending);
    if (holdN > 0) {
      const cut = pending.length - holdN;
      const head = pending.slice(0, cut);
      const tail = pending.slice(cut);
      this._zhold = tail;
      if (this._zholdTimer) clearTimeout(this._zholdTimer);
      this._zholdTimer = setTimeout(() => this.releaseZmodemHold(), 150);
      if (head.length) this.writeBytes(head);
      return;
    }
    this.releaseZmodemHold();
    if (bytes.length) this.writeBytes(bytes);
  }

  /**
   * 去掉 ZMODEM 噪音：CAN(0x18)、BS(0x08) 以及 "**" 开头的十六进制头。
   * 中止时这些字节会被远端 pty 原样回显，留在屏幕上就是一堆 ^^ 和方块。
   */
  stripZmodemNoise(bytes) {
    const out = [];
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i];
      if (b === 24 || b === 8) continue;
      if (b === 42 && bytes[i + 1] === 42) {
        // 跳到行尾，整段头都不要
        while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) i += 1;
        continue;
      }
      out.push(b);
    }
    return out;
  }

  /** Flush bytes that were held back but turned out not to be ZMODEM traffic. */
  releaseZmodemHold() {
    if (this._zholdTimer) {
      clearTimeout(this._zholdTimer);
      this._zholdTimer = null;
    }
    const held = this._zhold;
    this._zhold = null;
    if (held && held.length && !this.zmodemActive && !this.disposed) this.writeBytes(held);
  }

  /** Drop held bytes for good (they were a real ZMODEM header). */
  discardZmodemHold() {
    if (this._zholdTimer) {
      clearTimeout(this._zholdTimer);
      this._zholdTimer = null;
    }
    this._zhold = null;
  }

  /* ------------------------------------------------------------------ */
  /* connection                                                          */
  /* ------------------------------------------------------------------ */

  configPayload() {
    const s = this.session;
    return {
      host: s.host,
      port: Number(s.port) || 22,
      username: s.username,
      auth: {
        method: (s.auth && s.auth.method) || 'password',
        password: (s.auth && s.auth.password) || '',
        keyPath: (s.auth && s.auth.keyPath) || '',
        passphrase: (s.auth && s.auth.passphrase) || '',
      },
      term: s.term || 'xterm-256color',
      cols: this.lastSize.cols,
      rows: this.lastSize.rows,
      logging: { enabled: Boolean(s.logging && s.logging.enabled) },
      acceptNewHostKey: Boolean(s.acceptNewHostKey),
    };
  }

  connect() {
    if (this.disposed || !this.term) return;
    if (this.status === 'connecting' || this.status === 'connected') return;

    if (this.ws && this.ws.readyState === 1) this.send({ type: 'close' });
    this.closeWs();
    this._rejectPending('连接已重置');
    this.cancelZmodem();
    this.manualClose = false;
    this.decoder = new TextDecoder('utf-8');
    this.replayPending = false;
    /* 每次重连都重新决定要不要注入 TUI 提示符 */
    this._tuiPromptArmed = false;
    this._tuiPromptDone = false;
    this.term.reset();
    /*
     * 不在这里写"正在连接 xxx"。
     *
     * 原来会在终端顶部打一行黄色提示，但窗格右上角的 pane-actions
     * 已经显示主机和连接状态（鼠标悬停可见），这行是重复信息，
     * 而且连接成功后它还会留在回滚区里干扰视线。
     * 连接失败时下面的 reportError 仍会写出错误，不影响排错。
     */
    this.setStatus('connecting');
    this.fit();

    let ws;
    try {
      ws = new WebSocket(wsUrl());
    } catch (err) {
      this.reportError(err);
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.disposed || this.ws !== ws) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        return;
      }
      if (this.paneId) {
        this.send({ type: 'attach', paneId: this.paneId });
      } else {
        this.send({
          type: 'create',
          config: this.configPayload(),
          cols: this.lastSize.cols,
          rows: this.lastSize.rows,
        });
      }
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      try {
        this.onMessage(event.data);
      } catch (err) {
        this.reportError(err);
      }
    };

    ws.onerror = () => {};

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this._rejectPending('与服务器的连接已关闭');
      if (this.disposed || this.manualClose) return;
      if (this.status !== 'disconnected' && this.status !== 'error') {
        this.writeLine('\x1b[2m[与服务器的连接已关闭]\x1b[0m');
        this.setStatus('disconnected');
      }
      this.scheduleReconnect();
    };
  }

  reconnect() {
    if (this.status === 'connecting' || this.status === 'connected') return;
    this.restart();
  }

  /**
   * 只有「保活型」会话（带 startCommand，比如 tmux attach hermes）才自动重连：
   * 普通 shell 断开后交给用户手动重连，避免后台反复建会话。
   */
  scheduleReconnect() {
    if (!this.session.startCommand || this.disposed || this.manualClose) return;
    if (this._reconnectAttempts >= 5) {
      this.writeLine('\x1b[33m[自动重连失败，请手动重连]\x1b[0m');
      return;
    }
    const delay = Math.min(1000 * 2 ** this._reconnectAttempts, 15000);
    this._reconnectAttempts += 1;
    this.writeLine(`\x1b[2m[连接断开，${Math.round(delay / 1000)} 秒后自动重连（第 ${this._reconnectAttempts} 次）]\x1b[0m`);
    this._reconnectTimer = setTimeout(() => {
      if (this.disposed || this.manualClose) return;
      this.restart();
    }, delay);
  }

  restart() {
    if (this.disposed) return;
    this.manualClose = false;
    this.cancelZmodem();
    if (this.ws && this.ws.readyState === 1) this.send({ type: 'close' });
    this.closeWs();
    this._rejectPending('连接已重置');
    this.paneId = null;
    this._update({ paneId: null });
    this.status = 'idle';
    this.connect();
  }

  disconnect() {
    if (this.disposed) return;
    this.manualClose = true;
    this.cancelZmodem();
    this._rejectPending('连接已断开');
    if (this.ws && this.ws.readyState === 1) this.send({ type: 'close' });
    this.paneId = null;
    this._update({ paneId: null });
    this.setStatus('disconnected');
    const ws = this.ws;
    setTimeout(() => {
      if (!this.ws || this.ws === ws) this.closeWs();
    }, 80);
  }

  closeWs() {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  disposeWs() {
    this.closeWs();
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* server messages                                                     */
  /* ------------------------------------------------------------------ */

  onMessage(raw) {
    if (this.disposed) return;
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'pane':
        this.handlePane(msg);
        break;
      case 'status':
        this.handleStatus(msg);
        break;
      case 'data':
        this.handleData(msg);
        break;
      case 'hostkey':
        this.handleHostKey(msg).catch(() => {});
        break;
      case 'error':
        this.writeLine(`\x1b[1;31m${msg.message || '连接失败'}\x1b[0m`);
        this.setStatus('error');
        if (msg.code === 'pane_not_found') {
          this.paneId = null;
          this._update({ paneId: null });
        }
        break;
      case 'closed':
        this._rejectPending(msg.reason || '连接已关闭');
        if (this.status !== 'error') {
          this.writeLine(`\x1b[2m[${msg.reason || '连接已关闭'}]\x1b[0m`);
          this.setStatus('disconnected');
        }
        this.paneId = null;
        this._update({ paneId: null });
        this.closeWs();
        break;
      case 'log':
        this.logPath = msg.enabled ? msg.path || null : null;
        this._update({ logPath: this.logPath });
        this._notify(
          msg.enabled ? `会话日志已开启：${msg.path || this.logPath}` : '会话日志已停止'
        );
        break;
      case 'shell-open':
        this.focus();
        break;
      default:
        break;
    }
  }

  handlePane(msg) {
    this.paneId = msg.paneId || this.paneId;
    if (msg.title) this.session.name = msg.title;
    this.session.host = msg.host || this.session.host;
    this.session.port = msg.port || this.session.port;
    this.session.username = msg.username || this.session.username;
    this.connectedAt = msg.createdAt || this.connectedAt;

    if (msg.replay) {
      this.replayPending = true;
      this.decoder = new TextDecoder('utf-8');
      try {
        this.term.reset();
      } catch {
        /* ignore */
      }
    }

      if (msg.status === 'connected') {
      if (!this.connectedAt) this.connectedAt = Date.now();
      this.info = this.connectionInfo();
      this.setStatus('connected');
      this._reconnectAttempts = 0;
      this.sendStartCommand();
      this.sendTuiPrompt();
    } else if (msg.status === 'connecting') {
      this.setStatus('connecting');
    } else if (msg.status === 'closed') {
      this.setStatus('disconnected');
    }

    this._update({
      paneId: this.paneId,
      name: this.session.name,
      connectedAt: this.connectedAt,
      info: this.info,
    });
  }

  /** 连上后执行会话自带的启动命令（例如 tmux attach hermes-x）。 */
  sendStartCommand() {
    this._startCommandSent = false;
    if (!this.session.startCommand) return;
    this._startCommandSent = true;
    setTimeout(() => {
      if (this.disposed) return;
      this.send({ type: 'input', data: `${this.session.startCommand}\r` });
    }, 600);
  }

  /**
   * 可选：连接后把本次会话的提示符换成 TUI 风格。
   * 只 export PS1，不动服务器上的任何文件；默认关闭，且带 startCommand
   * 的会话（tmux attach 等）不注入，免得命令打进 tmux 里。
   */
  sendTuiPrompt() {
    const settings = getState().settings || {};
    if (!settings.tuiPrompt || this.session.startCommand) return;
    /*
     * 连接状态到达时 shell 可能还没就绪，太早的输入会被丢掉。
     * 正常时机由第一段真实输出触发（见 handleData），这里只做兜底。
     */
    clearTimeout(this._tuiPromptTimer);
    this._tuiPromptArmed = false;
    this._tuiPromptDone = false;
    this._tuiPromptTimer = setTimeout(() => this.injectTuiPrompt(), 8000);
  }

  /** 真正投递一次，投完就结束（避免重复回显） */
  injectTuiPrompt() {
    if (this.disposed || this._tuiPromptDone) return;
    this._tuiPromptDone = true;
    clearTimeout(this._tuiPromptTimer);
    this.send({ type: 'input', data: "export PS1='[\\u@\\h \\W]\\$ '\r" });
  }

  /** 当前终端配色：TUI 皮肤固定绿字黑底，其它皮肤用会话自己的配色 */
  schemeName() {
    const settings = getState().settings || {};
    if (settings.theme === 'tui') return 'tui';
    return this.session.colorScheme || 'traditional';
  }

  /** 切皮肤时立即刷新配色（xterm 支持运行时改 theme） */
  applyScheme() {
    if (!this.term) return;
    this.term.options.theme = themeOf(this.schemeName());
  }

  handleStatus(msg) {
    if (msg.state === 'connecting') {
      this.setStatus('connecting');
    } else if (msg.state === 'connected') {
      if (!this.connectedAt) this.connectedAt = Date.now();
      this.info = msg.info || this.connectionInfo(msg.auth);
      this.setStatus('connected');
      this._reconnectAttempts = 0;
      this.sendStartCommand();
      this.sendTuiPrompt();
      this._update({ info: this.info, connectedAt: this.connectedAt });
    } else if (msg.state === 'error') {
      this.setStatus('error');
    } else if (msg.state === 'closed' || msg.state === 'disconnected') {
      this.setStatus('disconnected');
    }
  }

  connectionInfo(auth) {
    return {
      host: this.session.host,
      port: this.session.port,
      username: this.session.username,
      auth: auth || (this.session.auth && this.session.auth.method) || 'ssh',
    };
  }

  handleData(msg) {
    const bytes = this.base64ToBytes(msg.b64);
    // 非回放的输出说明对端正在干活（比如跑 find），用来点亮「工作中」图标
    if (!msg.replay) {
      this.markBusy();
      /*
       * 第一段真实输出说明 shell 已经起来了，等提示符画完再注入 TUI PS1；
       * 每个连接只注入一次，避免命令在终端里回显两遍。
       */
      if (this._tuiPromptTimer && !this._tuiPromptDone && !this._tuiPromptArmed) {
        this._tuiPromptArmed = true;
        setTimeout(() => this.injectTuiPrompt(), 1200);
      }
    }
    if (msg.replay) {
      this.write(this.decoder.decode(bytes, { stream: true }));
      return;
    }

    /*
     * 取消 ZMODEM 后的静默期：过滤远端回显的协议噪音。
     *
     * abort() 会发 CAN×5 + BS×5，远端 pty 把这些字节原样回显回来，
     * 屏幕上就是提示符前面一串方块（截图里那个乱码）。
     * 静默期内把 CAN(0x18) / BS(0x08) 和 "**" 开头的十六进制头全部丢掉。
     *
     * 窗口 3000ms：实测回显经常在 1.5 秒后才到，原来设 1500 会漏。
     */
    if (Date.now() < this._zmodemQuietUntil) {
      const cleaned = this.stripZmodemNoise(bytes);
      if (cleaned.length) this.writeBytes(cleaned);
      return;
    }

    /*
     * ZMODEM 检测：自己判断签名，不把数据流交给 sentry.consume()。
     *
     * 为什么不用 sentry.consume：
     *   zmodem.js 内部维护一个 _cache，没匹配到签名时执行
     *   `_cache.splice(21)` —— 只保留最后 21 字节，其余直接丢弃。
     *   而 _to_terminal 只传「当前块」，_cache 里被扣住的部分
     *   永远输出不出来。表现就是提示符被吃掉半截（比如只剩 "y3138@de"）。
     *
     * 现在的做法：
     *   1. 正常数据立刻写终端，一个字不扣
     *   2. 只有真的看到 "**\x18"（ZMODEM 签名）才交给 sentry 处理
     *   3. 签名可能被切在块边界，所以只扣住尾部 2 字节等下一块
     */
    if (!this.sentry) {
      this.write(this.decoder.decode(bytes, { stream: true }));
      return;
    }

    const all = this._zhold ? this._zhold.concat(bytes) : bytes;
    this._zhold = null;

    // 找签名 "**" + ZDLE(0x18)
    let sigAt = -1;
    for (let i = 0; i + 2 < all.length; i += 1) {
      if (all[i] === 42 && all[i + 1] === 42 && all[i + 2] === 24) {
        sigAt = i;
        break;
      }
    }

    if (sigAt < 0) {
      /*
       * 没有签名：只把可能被切开的尾部留下来等下一块，
       * 前面全部立刻输出。尾部最多 2 字节（"**" 或 "*\x18"）。
       */
      const n = all.length;
      let hold = 0;
      if (n >= 1 && all[n - 1] === 42) hold = 1;
      if (n >= 2 && all[n - 1] === 42 && all[n - 2] === 42) hold = 2;
      if (n >= 2 && all[n - 1] === 24 && all[n - 2] === 42) hold = 2;

      if (hold > 0) {
        const cut = n - hold;
        if (cut > 0) this.writeBytes(all.slice(0, cut));
        this._zhold = all.slice(cut);
      } else if (n > 0) {
        this.writeBytes(all);
      }
      return;
    }

    // 找到签名：签名之前的内容正常输出，签名及之后交给 sentry
    if (sigAt > 0) this.writeBytes(all.slice(0, sigAt));
    try {
      this.sentry.consume(all.slice(sigAt));
    } catch {
      // 解析失败就当普通输出，不能让终端挂掉
      this.writeBytes(all.slice(sigAt));
    }
    this.replayPending = false;
  }

  async handleHostKey(msg) {
    if (msg.action === 'added') {
      this._notify(
        `首次连接 ${msg.id}，已记录主机密钥 ${String(msg.fingerprint || '').slice(0, 22)}…`
      );
      return;
    }
    if (msg.action === 'changed') {
      this._notify(`主机密钥已更新：${msg.id}`);
      return;
    }
    if (msg.action !== 'mismatch') return;

    let ok = false;
    try {
      ok = await this._confirmFn({
        title: '主机密钥不匹配',
        message:
          `服务器 <b>${escapeHtml(msg.id)}</b> 的主机密钥与记录不一致！<br>` +
          '可能存在中间人攻击。<br><br>' +
          `记录：<span class="mono">${escapeHtml(msg.known)}</span><br>` +
          `当前：<span class="mono">${escapeHtml(msg.fingerprint)}</span><br><br>` +
          '确认这是目标服务器并信任新密钥吗？',
        danger: true,
        okLabel: '信任并重连',
        cancelLabel: '取消',
      });
    } catch (err) {
      this._notify('主机密钥确认失败：' + (err && err.message ? err.message : err));
      return;
    }
    if (!ok || this.disposed) return;
    this.session.acceptNewHostKey = true;
    this._update({ session: { ...this.session } });
    this.restart();
  }

  /*
   * 连接关闭 / 重置时调用，用来 reject 所有等待中的请求。
   *
   * SFTP 移除后已经没有挂起请求了，但这个方法在关闭、重连、
   * dispose 等路径上都还调用着，保留空实现避免改动扩散到那些地方。
   */
  _rejectPending() {}

  /* ------------------------------------------------------------------ */
  /* agent detection                                                     */
  /* ------------------------------------------------------------------ */

  _isActive() {
    try {
      if (typeof this.callbacks.isActive === 'function') return Boolean(this.callbacks.isActive());
    } catch {
      /* fall through to the store */
    }
    return getState().activeTabId === this.id;
  }

  /**
   * 解析 hermes 的 OSC 7501「程序状态协议」。
   *
   * 格式（来自 hermes_cli/terminal_notify.py）：
   *   ESC ] 7501 ; state=<状态> : app=<app> [ : kind=<类型> ] [ : msg=<base64> ] ESC \
   *
   * 状态：idle / working / done / blocked / error，另有 state=clear 表示清空。
   * kind 只在 blocked 时出现：permission / question / auth。
   *
   * 这是 agent 自己上报的，比猜终端画面准得多 —— 不再需要 capture-pane。
   */
  /*
   * agent 状态相关方法已整体移除。
   *
   * 原来这里有一套 OSC 7501 解析 + 终端画面推断，用来判断远程 agent
   * 是工作中 / 等你确认 / 干完了，并推到侧栏和标题栏。
   * 移除后终端只负责连接、输入输出、ZMODEM、查找、复制上下文。
   */

  readBottomLines(count = 60) {
    if (!this.term) return [];
    const buffer = this.term.buffer.active;
    const rows = this.term.rows || 30;
    // Read the live visible screen (baseY..baseY+rows), not the scrollback:
    // this is the equivalent of Herdr's "live bottom" snapshot.
    const end = buffer.baseY + rows;
    const visibleRows = Math.max(1, Math.min(count, rows));
    const start = Math.max(0, end - visibleRows);
    const lines = [];
    for (let i = start; i < end; i += 1) {
      const line = buffer.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    return lines;
  }

  /**
   * 复制上下文：把屏幕最近 N 行整段复制到剪贴板。
   * 比用鼠标框选方便 —— 要贴日志给 agent 看的时候，一行行选很累。
   */
  copyContext(lines = 40) {
    if (!this.term) return;
    let text = this.readBottomLines(lines)
      .map((line) => line.replace(/\s+$/, ''))
      .join('\n')
      .replace(/^\n+/, '');
    // 太长的画面截断一下，避免把几百 KB 塞进剪贴板
    if (text.length > 4096) text = text.slice(-4096);
    if (!text.trim()) {
      this._notify('屏幕是空的，没有可复制的内容');
      return;
    }
    writeClipboard(text).then((ok) => {
      this._notify(ok ? `已复制最近 ${lines} 行上下文` : '复制失败：剪贴板不可用');
    });
  }

  /* ------------------------------------------------------------------ */
  /* ZMODEM                                                              */
  /* ------------------------------------------------------------------ */

  setZmodem(active, text, upload = false, progress = null) {
    if (active) {
      this.zmodem = {
        active: true,
        text: text || 'ZMODEM 传输中…',
        upload: Boolean(upload),
        // { name, done, total, percent } —— 传输进度，没开始传时为 null
        progress: progress || null,
      };
      this._update({ zmodem: this.zmodem });
    } else {
      this.zmodem = null;
      this._update({ zmodem: null });
    }
  }

  /** 更新 ZMODEM 进度条（节流到 ~10fps，避免每个数据块都重渲染）。 */
  updateZmodemProgress(name, done, total, upload) {
    if (!this.zmodem || !this.zmodem.active) return;
    const now = Date.now();
    if (this._zmodemProgressAt && now - this._zmodemProgressAt < 120 && done < total) return;
    this._zmodemProgressAt = now;
    const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const progress = { name, done, total, percent, upload: Boolean(upload) };
    if (this.zmodem) this.zmodem.progress = progress;
    this.emitZmodemProgress(progress);
  }

  /**
   * 订阅传输进度。只通知当前窗格里的进度条，不触发全局 store 更新，
   * 所以一个窗格在传文件时，其它窗格照常输入、滚动、切标签。
   */
  onZmodemProgress(handler) {
    if (typeof handler !== 'function') return () => {};
    this._progressListeners.add(handler);
    return () => this._progressListeners.delete(handler);
  }

  emitZmodemProgress(progress) {
    for (const handler of this._progressListeners) {
      try {
        handler(progress);
      } catch {
        /* ignore */
      }
    }
  }

  onZmodemDetect(detection) {
    let zsession;
    try {
      zsession = detection.confirm();
    } catch {
      return;
    }
    if (!zsession) return;
    this.zmodemActive = true;
    // The header that just got recognised must never reach the screen.
    this.discardZmodemHold();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._busyTimer) {
      clearTimeout(this._busyTimer);
      this._busyTimer = null;
    }
    this.stopScript();
    this.zsession = zsession;
    const isUpload = zsession.type === 'send';
    this.setZmodem(
      true,
      isUpload ? 'ZMODEM 上传：选择要发送的文件' : 'ZMODEM 下载中…',
      isUpload
    );

    const done = () => {
      if (this.zsession !== zsession) return;
      this.zsession = null;
      this.zmodemActive = false;
      if (this._zmodemWatchdog) {
        clearInterval(this._zmodemWatchdog);
        this._zmodemWatchdog = null;
      }
      this._zmodemQuietUntil = Date.now() + 3000;
      this.setZmodem(false);
      /*
       * 焦点恢复要延迟 + 重试。
       *
       * 立刻 focus() 通常无效：此时 ZMODEM 会话刚结束，
       * 远端还没把提示符画出来，而且 iframe/对话框可能还占着焦点。
       * 实测用户必须手动点一下终端才能继续输入。
       *
       * 这里做 3 次尝试（0 / 120 / 400 ms），前一次失败后一次兜底。
       */
      this._restoreFocus();
      this._notify('ZMODEM 传输结束');
    };

    /*
     * 超时兜底：ZMODEM 卡住时（远端崩了、网络断了）也要能自己收尾，
     * 否则进度条会永远挂在界面上，用户只能手动点取消。
     * 下载按「5 分钟无任何进展」算卡住；上传按 10 分钟。
     */
    const idleLimit = isUpload ? 10 * 60 * 1000 : 5 * 60 * 1000;
    this._zmodemLastActivity = Date.now();
    const watchdog = setInterval(() => {
      if (this.zsession !== zsession) {
        clearInterval(watchdog);
        return;
      }
      if (Date.now() - (this._zmodemLastActivity || 0) < idleLimit) return;
      clearInterval(watchdog);
      this._notify('ZMODEM 超时，已停止传输');
      this.cancelZmodem();
    }, 5000);
    this._zmodemWatchdog = watchdog;

    try {
      zsession.on('session_end', done);
    } catch {
      /* ignore */
    }

    /*
     * zmodem.js 会在 5 秒没有文件时发一个保活的 ZSINIT。lrzsz 的 rz 对这个
     * 组合（ZSINIT + 随后的中止）会内存出错，报 "free(): double free"。
     * 用户在文件选择框前多停一会儿很正常，所以直接把空闲保活关掉。
     */
    try {
      if (typeof zsession._stop_keepalive === 'function') zsession._stop_keepalive();
      zsession._start_keepalive = () => {};
    } catch {
      /* ignore */
    }

    if (!isUpload) {
      try {
        zsession.on('offer', (offer) => {
          const details = offer.get_details();
          const total = Number(details.size) || 0;
          const chunks = [];
          let received = 0;
          this.setZmodem(true, `下载：${details.name}`, false, {
            name: details.name,
            done: 0,
            total,
            percent: 0,
          });
          offer
            .accept({
              // 自己收数据，顺便更新进度；结束后再交给浏览器存盘
              on_input: (data) => {
                const chunk = data instanceof Uint8Array ? data : Uint8Array.from(data || []);
                chunks.push(chunk);
                received += chunk.length;
                this._zmodemLastActivity = Date.now();
                this.updateZmodemProgress(details.name, received, total, false);
              },
            })
            .then((payloads) => {
              if (this.disposed) return;
              /*
               * 用 Go 的保存对话框，不用 Z.Browser.save_to_disk。
               *
               * save_to_disk 会触发 WebView2 的内置下载，Windows 弹出
               * 一个默认目录是 Downloads 的系统「另存为」框，而 WebView2
               * 的下载进程对那个目录没有写权限（沙箱账户只读），
               * 于是报「你没有权限在此位置保存文件」。
               *
               * 走 Go 的话对话框和写文件都由 MySSH 主进程做，权限跟着
               * 主进程走，不会有沙箱问题。
               */
              this.saveZmodemFile(details, chunks, payloads);
              /*
               * 文件已经交给浏览器保存，立刻松开引用。
               * 一个 500MB 的文件在这里会占满 500MB 内存，直到 GC 才发现没人用；
               * 主动置空能让它早点被回收。
               */
              chunks.length = 0;
              /*
               * 文件已经存到磁盘了，进度条要立刻收起来。
               *
               * 不能只等 session_end：save_to_disk 之后远端不一定再发结束信号，
               * 有些实现会直接回到提示符，于是进度条一直挂着不消失。
               * 这里主动收尾，并清掉 zsession 让后续的 session_end 变成空操作。
               */
              if (this.zsession === zsession) {
                this.zsession = null;
                this.zmodemActive = false;
                if (this._zmodemWatchdog) {
                  clearInterval(this._zmodemWatchdog);
                  this._zmodemWatchdog = null;
                }
                this._zmodemQuietUntil = Date.now() + 3000;
                this.setZmodem(false);
                this.focus();
              }
            })
            .catch((err) => {
              if (this.disposed) return;
              this._notify('ZMODEM 接收失败：' + err);
              // 失败了也别把进度条留在屏幕上
              if (this.zsession === zsession) {
                this.zsession = null;
                this.zmodemActive = false;
                this.setZmodem(false);
              }
            });
        });
        zsession.start();
      } catch (err) {
        this._notify('ZMODEM 启动失败：' + (err && err.message ? err.message : err));
        this.cancelZmodem();
      }
      return;
    }

    /*
     * 弹原生「选择文件」对话框。
     *
     * ZMODEM 的 on_detect 不是用户手势触发的，网页的 <input type="file">
     * 打不开（浏览器要求在点击事件里才能弹框）。Electron 版靠 preload 桥
     * window.__mysshFiles，Wails 版没有这个桥 —— 之前这段代码整段被跳过，
     * 所以 rz 永远弹不出选择框，远端只能一直发 CCCCCCC。
     *
     * 现在改成调 Go 的 PickFiles + ReadFilesForZmodem：
     * 原生对话框选文件，Go 读内容分块传回来，再交给 zmodem.js 发送。
     */
    this.setZmodem(true, 'ZMODEM 上传：正在选择文件…', true);
    this.pickFilesForZmodem()
      .then((files) => {
        if (this.disposed || this.zsession !== zsession) return;
        if (!files || !files.length) {
          this.cancelZmodem();
          return;
        }
        this.sendZmodemFiles(files);
      })
      .catch((err) => {
        if (this.disposed) return;
        this._notify('ZMODEM 选择文件失败：' + (err && err.message ? err.message : err));
        this.cancelZmodem();
      });
  }

  /*
   * 让用户选文件并把内容读成 File 对象，供 zmodem.js 发送。
   *
   * 两步：PickFiles 拿路径 → ReadFilesForZmodem 读内容。
   * 返回 File[]，空数组表示用户取消。
   */
  async pickFilesForZmodem() {
    const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;
    if (!app || typeof app.PickFiles !== 'function') {
      throw new Error('文件选择不可用（后端未就绪）');
    }

    const picked = await app.PickFiles({ title: '选择要通过 ZMODEM 发送的文件' });
    const paths = (picked && picked.paths) || [];
    if (!paths.length) return [];

    const files = [];
    for (const path of paths) {
      const res = await app.ReadFilesForZmodem({ path });
      if (!res || !res.chunks) continue;

      /*
       * 把 base64 分块拼回完整字节。
       * 用 base64 而不是整数数组：后端传 []int 会让 JSON 膨胀 3-4 倍。
       */
      const parts = [];
      for (const b64 of res.chunks) {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
        parts.push(arr);
      }
      let total = 0;
      for (const p of parts) total += p.length;
      const buf = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        buf.set(p, off);
        off += p.length;
      }

      files.push(new File([buf], res.name, { lastModified: res.mtime || Date.now() }));
    }
    return files;
  }

  /*
   * 保存 ZMODEM 接收到的文件。
   *
   * 走 Go 的 SaveFileForZmodem：对话框和写文件都由主进程做，
   * 权限跟着 MySSH 进程走。不用 Z.Browser.save_to_disk ——
   * 那会触发 WebView2 内置下载，Windows 弹的系统「另存为」框
   * 默认落在 Downloads，而 WebView2 下载进程对那里只读，
   * 报「你没有权限在此位置保存文件」。
   */
  async saveZmodemFile(details, chunks, payloads) {
    const name = (details && details.name) || 'download.bin';
    const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;
    if (!app || typeof app.SaveFileForZmodem !== 'function') {
      this._notify('保存不可用（后端未就绪）');
      return;
    }

    const parts = Array.isArray(chunks) && chunks.length ? chunks : (payloads || []);
    const b64Chunks = [];
    for (const p of parts) {
      if (!p) continue;
      let u8;
      if (p instanceof Uint8Array) u8 = p;
      else if (Array.isArray(p)) u8 = Uint8Array.from(p);
      else continue;
      let bin = '';
      for (let i = 0; i < u8.length; i += 1) bin += String.fromCharCode(u8[i]);
      b64Chunks.push(btoa(bin));
    }

    try {
      const res = await app.SaveFileForZmodem({ name, chunks: b64Chunks });
      if (!res || !res.ok) {
        this._notify(res && res.canceled ? '已取消保存' : '保存失败');
        return;
      }
      this._notify('已保存 ' + name + ' -> ' + res.path + '（' + res.bytes + ' 字节）');
    } catch (err) {
      this._notify('保存失败：' + (err && err.message ? err.message : err));
    }
  }
  sendZmodemFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) {
      this.cancelZmodem();
      return;
    }
    const Z = this.Zmodem || (typeof window !== 'undefined' ? window.Zmodem : null);
    if (!this.zsession || !Z || !Z.Browser || typeof Z.Browser.send_files !== 'function') {
      this._notify('ZMODEM 上传不可用：没有进行中的会话');
      this.cancelZmodem();
      return;
    }
    const total = list.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
    let sent = 0;
    this.setZmodem(true, `上传：${list[0].name}`, false, {
      name: list[0].name,
      done: 0,
      total,
      percent: 0,
    });
    try {
      const zsession = this.zsession;
      /*
       * FileReader 的 progress 事件对小文件几乎不触发（整个文件一次读完），
       * 所以不能靠 on_progress 算进度。改成轮询当前传输对象的 offset：
       * 已完成文件累加到 sent，正在传的那个用 get_offset()。
       */
      let currentXfer = null;
      let currentName = list[0].name;
      let completed = 0;
      const tick = setInterval(() => {
        /*
         * 传输已经结束就停掉定时器，不能只是 return ——
         * 那样这个 interval 会一直空转（每 150ms 醒一次），
         * 多个窗格积累下来就是持续的 CPU 和内存开销。
         */
        if (!this.zmodem || !this.zmodem.active) {
          clearInterval(tick);
          return;
        }
        const offset = currentXfer && typeof currentXfer.get_offset === 'function' ? currentXfer.get_offset() : 0;
        this.updateZmodemProgress(currentName, completed + offset, total, true);
      }, 150);
      const stopTick = () => clearInterval(tick);
      const result = Z.Browser.send_files(zsession, list, {
        on_offer_response: (file, xfer) => {
          if (!xfer) return;
          currentXfer = xfer;
          currentName = (file && file.name) || currentName;
        },
        on_file_complete: (file) => {
          completed += (file && Number(file.size)) || 0;
          currentXfer = null;
          this.updateZmodemProgress(currentName, completed, total, true);
        },
        on_progress: (file, xfer, bytes) => {
          if (bytes && bytes.length) sent += bytes.length;
        },
      });
      if (result && typeof result.then === 'function') result.then(stopTick, stopTick);
      else stopTick();
      if (result && typeof result.catch === 'function') {
        result.catch((err) => {
          if (this.disposed) return;
          this._notify('ZMODEM 上传失败：' + (err && err.message ? err.message : err));
          this.cancelZmodem();
        });
      }
      if (result && typeof result.then === 'function') {
        result.then(() => {
          if (this.disposed || this.zsession !== zsession) return;
          /*
           * 文件发完要主动发 ZFIN 收尾，否则 rz 会一直等着下一个文件，
           * 会话挂着不走，保活和后续的中止序列就会把终端搞乱。
           */
          try {
            const closing = zsession.close();
            if (closing && typeof closing.catch === 'function') closing.catch(() => {});
          } catch {
            this.cancelZmodem();
          }
        });
      }
    } catch (err) {
      this._notify('ZMODEM 上传失败：' + (err && err.message ? err.message : err));
      this.cancelZmodem();
    }
  }

  cancelZmodem() {
    const zsession = this.zsession;
    this.zsession = null;
    this.zmodemActive = false;
    if (this._zmodemWatchdog) {
      clearInterval(this._zmodemWatchdog);
      this._zmodemWatchdog = null;
    }
    this.discardZmodemHold();
    this._zmodemQuietUntil = Date.now() + 3000;
    if (zsession) {
      /*
       * Cancel means "tell the peer to give up": CAN×5 + BS×5 makes rz/sz
       * return to the shell right away. session.close() is NOT a cancel — it
       * throws unless the peer sits exactly between files, and when it throws
       * the Sentry keeps its session, silently swallowing every byte of
       * terminal output, so the prompt after `rz` never shows up.
       */
      try {
        zsession.abort();
      } catch {
        try {
          zsession.close();
        } catch {
          /* ignore */
        }
      }
    }
    /*
     * Last resort: a session still registered on the Sentry keeps eating the
     * terminal stream, so detach it explicitly. Normally abort() already
     * fired session_end and cleared it.
     */
    try {
      if (this.sentry && typeof this.sentry.get_confirmed_session === 'function') {
        if (this.sentry.get_confirmed_session() && typeof this.sentry._after_session_end === 'function') {
          this.sentry._after_session_end();
        }
      }
    } catch {
      /* ignore */
    }
    this.setZmodem(false);
    /*
     * 用 _restoreFocus 而不是直接 focus()。
     *
     * 取消的瞬间远端还在处理 CAN 序列、提示符还没画出来，
     * 立刻 focus() 经常抢不到焦点（用户得再点一下终端才能打字）。
     * _restoreFocus 会在 0 / 120 / 400ms 各试一次。
     */
    this._restoreFocus();
  }

  /* ------------------------------------------------------------------ */
  /* terminal helpers                                                    */
  /* ------------------------------------------------------------------ */

  scheduleFit() {
    if (this.fitTimer) cancelAnimationFrame(this.fitTimer);
    this.fitTimer = requestAnimationFrame(() => {
      this.fitTimer = null;
      this.fit();
    });
  }

  fit() {
    if (this.disposed || !this.term || !this.hostEl) return;
    try {
      if (this.hostEl.offsetWidth > 0 && this.hostEl.offsetHeight > 0) {
        this.fitAddon.fit();
      }
    } catch {
      /* ignore */
    }
  }

  focus() {
    if (this.disposed || !this.term) return;
    try {
      this.term.focus();
    } catch {
      /* ignore */
    }
  }

  /*
   * 多次尝试把焦点还给终端。
   *
   * ZMODEM 结束后立刻 focus() 常常不生效：远端可能还没画完提示符，
   * 也可能有别的元素（文件对话框残留、工具栏按钮）暂时占着焦点。
   * 分三次重试，每次检查当前焦点是否已经在终端里，已经在就不再打扰。
   */
  _restoreFocus() {
    if (this.disposed) return;
    const tryFocus = () => {
      if (this.disposed || !this.term) return;
      try {
        const el = this.term.element;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        // 焦点已经在终端内部就不用再抢
        if (el && active && el.contains(active)) return;
        this.term.focus();
      } catch {
        /* ignore */
      }
    };
    /*
     * 多试几次，覆盖不同延迟：
     *   0ms   —— 正常情况下立刻生效
     *   80ms  —— 提示符刚画完
     *   250ms —— 文件对话框关闭、焦点归还系统之后
     *   600ms —— 兜底（有的系统关框动画要半秒）
     *   1200ms —— 最后兜底
     */
    tryFocus();
    [80, 250, 600, 1200].forEach((ms) => setTimeout(tryFocus, ms));
  }

  write(text) {
    if (!text || this.disposed || !this.term) return;
    // 兜底：xterm 只接受字符串，传对象进去会抛解析错误
    const chunk = typeof text === 'string' ? text : String(text);
    try {
      this.term.write(chunk);
    } catch {
      /* terminal disposed */
    }
  }

  /**
   * 「有输出 = 正在执行命令」的粗略判断：每收到一段输出就点亮，
   * 安静 900ms 后自动熄灭。用来在没有代理时也能显示工作中 / 空闲。
   */
  markBusy() {
    if (!this._busy) {
      this._busy = true;
      this.emitBusy(true);
    }
    if (this._busyTimer) clearTimeout(this._busyTimer);
    this._busyTimer = setTimeout(() => {
      this._busy = false;
      this._busyTimer = null;
      this.emitBusy(false);
    }, 900);
  }

  onBusy(handler) {
    if (typeof handler !== 'function') return () => {};
    this._busyListeners.add(handler);
    return () => this._busyListeners.delete(handler);
  }

  emitBusy(value) {
    for (const handler of this._busyListeners) {
      try {
        handler(value);
      } catch {
        /* ignore */
      }
    }
  }

  writeLine(text) {
    this.write(text + '\r\n');
  }

  writeBytes(octets) {
    const bytes = octets instanceof Uint8Array ? octets : Uint8Array.from(octets || []);
    this.write(this.decoder.decode(bytes, { stream: true }));
  }

  base64ToBytes(b64) {
    const raw = atob(b64 || '');
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }

  bytesToBase64(octets) {
    const bytes = octets instanceof Uint8Array ? octets : Uint8Array.from(octets || []);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  sendRaw(octets) {
    this.send({ type: 'input-b64', b64: this.bytesToBase64(octets) });
  }

  /**
   * 运行脚本：把一个文本文件的每一行依次发送到当前会话（SecureCRT 的
   * "Run Script / Send File" 等价物）。行间留 350ms，等远端处理完。
   */
  runScript(text) {
    this.stopScript();
    const lines = String(text || '').split(/\r?\n/);
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (!lines.length) {
      this._notify('脚本是空的');
      return;
    }
    this._scriptRunning = true;
    this._scriptSent = 0;
    const step = () => {
      if (!this._scriptRunning || this.disposed) return;
      if (this._scriptSent >= lines.length) {
        this.stopScript();
        this._notify(`脚本执行完毕（${lines.length} 行）`);
        return;
      }
      const line = lines[this._scriptSent];
      this._scriptSent += 1;
      if (line.trim() && !line.trim().startsWith('#')) {
        this.send({ type: 'input', data: line + '\r' });
      }
      this._scriptTimer = setTimeout(step, 350);
    };
    step();
  }

  stopScript() {
    this._scriptRunning = false;
    if (this._scriptTimer) {
      clearTimeout(this._scriptTimer);
      this._scriptTimer = null;
    }
  }

  reportError(err) {
    const message = err && err.message ? err.message : String(err || '终端错误');
    this.writeLine(`\x1b[1;31m${message}\x1b[0m`);
    this.setStatus('error');
  }

  /* ------------------------------------------------------------------ */
  /* UI actions                                                          */
  /* ------------------------------------------------------------------ */

  setFindQuery(query) {
    this.findQuery = String(query || '');
  }

  toggleFind(show) {
    if (this.disposed) return false;
    const visible = typeof show === 'boolean' ? show : !this.findVisible;
    this.findVisible = visible;
    try {
      if (typeof this.callbacks.onFindChange === 'function') this.callbacks.onFindChange(visible);
    } catch {
      /* ignore UI callback failures */
    }
    if (!visible) this.focus();
    return visible;
  }

  findNext(query) {
    const q = typeof query === 'string' ? query : this.findQuery;
    if (q) this.findQuery = q;
    if (!q || !this.searchAddon || this.disposed) return false;
    try {
      this.searchAddon.findNext(q, { incremental: true });
      return true;
    } catch {
      return false;
    }
  }

  findPrevious(query) {
    const q = typeof query === 'string' ? query : this.findQuery;
    if (q) this.findQuery = q;
    if (!q || !this.searchAddon || this.disposed) return false;
    try {
      this.searchAddon.findPrevious(q, { incremental: true });
      return true;
    } catch {
      return false;
    }
  }

  setFontSize(size) {
    const next = Math.min(MAX_FONT, Math.max(MIN_FONT, Math.round(Number(size) || 14)));
    this.session.fontSize = next;
    try {
      if (this.term) this.term.options.fontSize = next;
    } catch {
      /* ignore */
    }
    this._update({ session: { ...this.session } });
    this.fit();
    return next;
  }

  setScheme(id) {
    this.session.colorScheme = id;
    try {
      if (this.term) this.term.options.theme = themeOf(id);
    } catch {
      /* ignore */
    }
    this._update({ session: { ...this.session } });
    return id;
  }


  copySelection() {
    const raw = this.term ? this.term.getSelection() : '';
    if (!raw) {
      this._notify('没有选中内容');
      return;
    }
    /*
     * 清理行尾空白。
     *
     * xterm 的缓冲区是定宽的：中文字符占 2 列，一行写不满时右边会补空格。
     * 直接复制会把那些空格带进剪贴板 —— 中英文混排时尤其明显，
     * 粘到别处就是一堆看不见的多余空格。
     *
     * 只去行尾（行首的空格可能是代码缩进，要保留）。
     */
    const text = raw
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/, ''))
      .join('\n')
      // 整段末尾的空行也去掉
      .replace(/\n+$/, '');
    if (!text) {
      this._notify('没有可复制的内容');
      return;
    }
    writeClipboard(text).then((ok) => {
      this._notify(ok ? '已复制到剪贴板' : '复制失败：剪贴板不可用');
      /*
       * 复制后清掉选中状态。
       * 否则下次按 Ctrl+C 会又复制一遍同样的内容，看起来像"中断没反应"。
       */
      if (ok && this.term) this.term.clearSelection();
    });
  }

  /**
   * 把当前选中的内容直接粘贴到终端（选择即粘贴）。
   *
   * 相当于 X11 的"中键粘贴"：不用先 Ctrl+C 再 Ctrl+V，
   * 选好文字直接把它打进终端。
   *
   * 注意这里是"用选区内容"，不是"用剪贴板内容" ——
   * 两者可能不同，用户想要的是眼前选中的那段。
   */
  copyAndPaste() {
    const raw = this.term ? this.term.getSelection() : '';
    if (!raw) {
      this._notify('没有选中内容');
      return;
    }
    // 和 copySelection 用同一套清理规则，避免把行尾补的空格打进去
    const text = raw
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n+$/, '');
    if (!text) {
      this._notify('没有可粘贴的内容');
      return;
    }
    if (this.term && !this.disposed) this.term.paste(text);
    this._notify(`已粘贴选中的 ${text.length} 个字符`);
  }

  async pasteClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text && this.term && !this.disposed) this.term.paste(text);
    } catch {
      this._notify('粘贴失败：请允许浏览器访问剪贴板，或使用 Ctrl+Shift+V 授权');
    }
  }

    /*
     * Ctrl+V 粘贴。
     *
     * 分两种情况：
     *   1. 剪贴板里有文件 → 弹系统文件框选文件，上传到远端 /tmp，
     *      然后把远端路径贴到命令行（前面加 # 注释掉，不会被执行）
     *   2. 纯文字 → 直接粘贴到终端
     *
     * 文件检测：浏览器剪贴板 API 读不到文件列表，所以这里改成
     * "Ctrl+V 时如果按住 Shift，就走文件上传"的约定太隐晦了。
     * 更好的做法：直接读剪贴板里有没有文件 —— 现代 WebView2 支持
     * clipboard.read() 拿到 ClipboardItem，带 kind === 'file'。
     * 拿不到就退回文字粘贴。
     */
  async smartPaste() {
    /*
     * 诊断日志：粘贴这条链路涉及好几个环节（Go 读剪贴板、
     * paneId 是否就绪、上传接口），出问题时只看界面看不出卡在哪一步。
     * 每一步都写进 frontend.log，排查时直接翻文件。
     */
    const dbg = (msg) => {
      try {
        const a = window.go && window.go.main && window.go.main.App;
        if (a && typeof a.LogFrontend === 'function') {
          a.LogFrontend({ level: 'info', message: '[粘贴] ' + msg }).catch(() => {});
        }
      } catch {
        /* ignore */
      }
    };

    /*
     * 先问 Go 剪贴板里有没有文件。
     *
     * 必须走 Go：资源管理器 Ctrl+C 复制文件时放的是 CF_HDROP，
     * Chromium 的 navigator.clipboard.read() 读不到这个 Windows
     * 专有格式，所以在浏览器侧判断永远返回"没有文件"，
     * 用户按 Ctrl+V 就会完全没反应。
     */
    const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;
    dbg(`window.go 存在=${Boolean(app)} paneId=${this.paneId || '(空)'}`);
    if (app && typeof app.ReadClipboardFiles === 'function') {
      try {
        const res = await app.ReadClipboardFiles({});
        const paths = (res && res.paths) || [];
        dbg(`剪贴板文件数=${paths.length} ${paths.join(',')}`);
        if (paths.length) {
          await this.uploadFilesToRemote(paths);
          return;
        }
      } catch (err) {
        dbg('读剪贴板异常: ' + (err && err.message ? err.message : err));
        /* 读不到就按文字粘贴 */
      }
    } else {
      dbg('ReadClipboardFiles 方法不存在');
    }
    // 没有文件就按文字粘贴
    dbg('走文字粘贴分支');
    await this.pasteClipboard();
  }

    /*
     * 从剪贴板读文件列表。
     *
     * 只有 WebView2/Chromium 的 navigator.clipboard.read() 能拿到，
     * 而且需要用户授权。拿不到返回空数组，调用方退回文字粘贴。
     */
    async readClipboardFiles() {
      try {
        if (typeof navigator === 'undefined' || !navigator.clipboard || !navigator.clipboard.read) {
          return [];
        }
        const items = await navigator.clipboard.read();
        const out = [];
        for (const item of items) {
          for (const type of item.types) {
            if (type.startsWith('image/') || type === 'text/plain') continue;
            const blob = await item.getType(type);
            out.push({ blob, type });
          }
        }
        return out;
      } catch {
        return [];
      }
    }

    /*
     * 把剪贴板里的文件上传到远端。
     *
     * Wails 里没法直接把 Blob 交给 Go，所以：
     *   - 先用系统文件框让用户重新选一次（最可靠，也能选多个）
     *   - 选好后调 UploadToPane，后端分块 base64 写进终端
     *
     * 这一步不能省：剪贴板里的文件在浏览器沙箱里拿不到本地路径，
     * 必须通过原生文件框才能读到真实文件。
     */
  /*
   * 把本地文件上传到远端 /tmp。
   *
   * paths 由调用方给：smartPaste 从剪贴板 CF_HDROP 读到的，
   * 或者菜单里手动弹框选的。不传就自己弹框。
   */
  async uploadFilesToRemote(paths) {
    const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;
    const dbg = (msg) => {
      try {
        if (app && typeof app.LogFrontend === 'function') {
          app.LogFrontend({ level: 'info', message: '[上传] ' + msg }).catch(() => {});
        }
      } catch {
        /* ignore */
      }
    };
    if (!app || typeof app.UploadToPane !== 'function') {
      this._notify('文件上传不可用（后端未就绪）');
      return;
    }

    let list = Array.isArray(paths) ? paths.filter(Boolean) : [];
    dbg(`待上传 ${list.length} 个文件, paneId=${this.paneId || '(空)'}`);
    if (!list.length) {
      // 没给路径就弹框让用户选
      if (typeof app.PickFiles !== 'function') {
        this._notify('文件上传不可用（后端未就绪）');
        return;
      }
      let picked;
      try {
        picked = await app.PickFiles({ title: '选择要上传到远端的文件' });
      } catch (err) {
        this._notify('打开文件选择框失败：' + (err && err.message ? err.message : err));
        return;
      }
      list = (picked && picked.paths) || [];
      if (!list.length) return; // 用户取消
    }

    if (!this.paneId) {
      dbg('paneId 为空，中止上传');
      this._notify('请先连接会话');
      return;
    }

    this._notify(`正在上传 ${list.length} 个文件…`);
    let res;
    try {
      res = await app.UploadToPane({ paneId: this.paneId, localPaths: list, remoteDir: '/tmp' });
      dbg('UploadToPane 返回: ' + JSON.stringify(res));
    } catch (err) {
      dbg('UploadToPane 异常: ' + (err && err.message ? err.message : err));
      this._notify('上传失败：' + (err && err.message ? err.message : err));
      return;
    }

      const uploaded = (res && res.uploaded) || [];
      const ok = uploaded.filter((x) => x.ok);
      const bad = uploaded.filter((x) => !x.ok);
      for (const b of bad) {
        this._notify(`上传 ${b.name} 失败：${b.error || '未知错误'}`);
      }
      if (!ok.length) return;

      const remotes = ok.map((x) => x.remote);
      this.writeLine(`\x1b[36m[已上传到服务器] ${remotes.join('  ')}\x1b[0m`);
      /*
       * 贴在输入行前面加 # 当注释，然后自动回车把它执行掉：
       * 注释不会运行任何东西，回显出来当记录，用户拿到一个干净的提示符。
       */
      this.pasteAsComment(`# ${remotes.join(' ')}`);
    }

    /*
     * 把一行注释贴到输入行并自动回车。
     * shell 把 # 开头的整行当注释，不会有任何副作用。
     */
    pasteAsComment(line) {
      if (!this.term || this.disposed) return;
      this.term.paste(line);
      setTimeout(() => {
        if (this.disposed) return;
        this.send({ type: 'input', data: '\r' });
      }, 120);
    }

  selectAll() {
    if (this.term && !this.disposed) this.term.selectAll();
  }

  clear() {
    if (this.term && !this.disposed) this.term.clear();
  }

  toggleLog() {
    if (!this.ws || this.ws.readyState !== 1 || this.status !== 'connected') {
      this._notify('请先连接会话，再开启日志');
      return;
    }
    this.send({ type: 'log', enabled: !this.logPath });
  }

  /* ------------------------------------------------------------------ */
  /* lifecycle                                                           */
  /* ------------------------------------------------------------------ */

  _update(patch) {
    if (this.disposed || !this.id) return;
    try {
      this._updateTab(this.id, patch);
    } catch {
      /* never let a store failure take the terminal down */
    }
  }

  setStatus(status) {
    this.status = status;
    this._update({ status });
  }

  dispose(options = {}) {
    if (this.disposed) return;
    const closePane = options.closePane !== false;
    this.disposed = true;
    this.manualClose = true;

    if (this.detectTimer) {
      clearTimeout(this.detectTimer);
      this.detectTimer = null;
    }
    if (this._doneTimer) {
      clearTimeout(this._doneTimer);
      this._doneTimer = null;
    }
    if (this._doneSettle) {
      clearTimeout(this._doneSettle);
      this._doneSettle = null;
    }
    // 右键菜单可能还开着（ContextMenu 是全局的），顺手关掉
    hideContextMenu();
    this.discardZmodemHold();
    if (this.fitTimer) {
      cancelAnimationFrame(this.fitTimer);
      this.fitTimer = null;
    }
    if (this.ro) {
      try {
        this.ro.disconnect();
      } catch {
        /* ignore */
      }
      this.ro = null;
    }
    if (this.zsession) {
      try {
        this.zsession.close();
      } catch {
        /* ignore */
      }
      this.zsession = null;
    }
    this.zmodemActive = false;
    if (this._zmodemWatchdog) {
      clearInterval(this._zmodemWatchdog);
      this._zmodemWatchdog = null;
    }
    if (closePane && this.ws && this.ws.readyState === 1) {
      try {
        this.ws.send(JSON.stringify({ type: 'close' }));
      } catch {
        /* ignore */
      }
    }
    this.closeWs();
    this._rejectPending('终端已关闭');

    try {
      if (this.term) this.term.dispose();
    } catch {
      /* ignore */
    }
    this.term = null;
    this.fitAddon = null;
    this.searchAddon = null;
    this.sentry = null;
    try {
      if (this.hostEl) this.hostEl.replaceChildren();
    } catch {
      /* ignore */
    }
  }
}

export default TerminalSession;
