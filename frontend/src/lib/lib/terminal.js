import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { CanvasAddon } from '@xterm/addon-canvas';
import { themeOf } from './themes.js';
import { detectScreen, applyTransition, labelFor, STATE_LABEL } from './agent-detect.js';
import {
  getState,
  updateTab,
  toast,
  confirm as confirmDialog,
  showAgentNotice,
  setLiveAgent,
  clearLiveAgent,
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
const SFTP_TIMEOUT_MS = 30000;

/* Ctrl+V 智能粘贴：超过这个规模就写到服务器 /tmp，而不是往终端里刷 */
const LARGE_PASTE_CHARS = 3000;
const LARGE_PASTE_LINES = 40;
const CLIP_CHUNK = 4 * 1024 * 1024;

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

    this.agent = initial.agent || null;
    this.agentLabelOverride = '';
    this.agentReportAt = 0;
    this.agentViewed = Boolean(getState().activeTabId === this.id);
    this.lastAgentKey = '';
    this.dynamicTitle = '';

    this.sftpPending = new Map();
    this.sftpSeq = 0;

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

    term.parser.registerOscHandler(7501, (data) => {
      this.setAgentStatus(data);
      return true;
    });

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
      // Typing means the user is interacting: stop trusting a stale OSC
      // report and let the live screen take over again.
      if (this.agent && this.agent.source === 'osc') this.agentReportAt = 0;
      /*
       * 记录用户正在输入的命令行，用来认出他跑的是哪个 profile。
       *
       * 为什么需要这个：hermes 的 OSC 7501 只报 app=hermes，不带 profile 名，
       * 所以 agent2 / agent3 在终端看来是一样的。但用户敲的是 `agent2`，
       * 回车那一刻我们就知道这个窗格跑的是哪个 profile 了。
       */
      this._trackCommandLine(data);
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

  /**
   * 记录用户正在输入的命令行，回车时判断是不是启动了 agent。
   *
   * 为什么需要：hermes 的 OSC 7501 只报 app=hermes，不带 profile 名，
   * 所以 agent2 / agent3 在终端看来完全一样。但用户敲的是 agent2，
   * 回车那一刻就知道这个窗格跑的是哪个 profile 了。
   *
   * 只处理退格、回车这类简单编辑；方向键/历史记录会重置缓冲区（宁可不认，也不认错）。
   */
  _trackCommandLine(data) {
    if (typeof data !== 'string') return;
    if (this._cmdBuf === undefined) this._cmdBuf = '';

    for (const ch of data) {
      const code = ch.charCodeAt(0);
      if (ch === '\r' || ch === '\n') {
        this._onCommandSubmitted(this._cmdBuf);
        this._cmdBuf = '';
        continue;
      }
      if (ch === '\x7f' || ch === '\b') {
        this._cmdBuf = this._cmdBuf.slice(0, -1);
        continue;
      }
      if (ch === '\x03' || ch === '\x15') {
        this._cmdBuf = '';
        continue;
      }
      if (code < 32 && ch !== '\t') {
        // 其它控制字符（方向键转义序列等）让缓冲区不可信，清掉
        this._cmdBuf = '';
        continue;
      }
      if (this._cmdBuf.length < 512) this._cmdBuf += ch;
    }
  }

  /** 回车时调用：从命令里认出 agent 的 profile 名。 */
  _onCommandSubmitted(cmd) {
    const line = String(cmd || '').trim();
    if (!line) return;
    /*
     * 支持这些写法：
     *   agent2 / agent3 / hermes
     *   ./agent2
     *   ~/.local/bin/agent2
     *   agent2 --resume xxx
     *   hermes -p agent2
     */
    const first = line.split(/\s+/)[0];
    const base = first.replace(/^.*\//, '');
    if (/^(hermes|agent\d+)$/.test(base)) {
      this.agentProfile = base;
      this._notifyLiveAgent();
      return;
    }
    const byFlag = line.match(/\s-p\s+([A-Za-z0-9_-]+)/);
    if (/^hermes\b/.test(base) && byFlag) {
      this.agentProfile = byFlag[1];
      this._notifyLiveAgent();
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
    if (Date.now() < this._zmodemQuietUntil) {
      bytes = this.stripZmodemNoise(bytes);
      if (!bytes.length) return;
    }
    const pending = this._zhold ? this._zhold.concat(bytes) : bytes;
    const looksLikeHeader = (list) => {
      for (let i = 0; i + 2 < list.length; i += 1) {
        if (list[i] === 42 && list[i + 1] === 42 && list[i + 2] === 24) return true;
      }
      // "**" may be split across packets; hold while the tail could still grow
      // into a signature.
      const last = list[list.length - 1];
      const prev = list[list.length - 2];
      return last === 42 || (last === 24 && prev === 42);
    };
    if (looksLikeHeader(pending)) {
      this._zhold = pending;
      if (this._zholdTimer) clearTimeout(this._zholdTimer);
      this._zholdTimer = setTimeout(() => this.releaseZmodemHold(), 150);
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
    this.writeLine(
      `\x1b[1;33m正在${this.paneId ? '附加到' : '连接'} ${this.session.username}@${this.session.host}:${this.session.port} …\x1b[0m`
    );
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
      case 'agent':
        this.applyServerAgent(msg);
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
      case 'sftp':
        this.handleSftp(msg);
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

    if (msg.agent) this.applyServerAgent(msg.agent);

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
    } else if (this.sentry) {
      try {
        this.sentry.consume(bytes);
      } catch {
        // A malformed ZMODEM detection must not take the whole terminal
        // down; fall back to rendering the bytes as ordinary output.
        this.write(this.decoder.decode(bytes, { stream: true }));
      }
      this.replayPending = false;
    } else {
      this.write(this.decoder.decode(bytes, { stream: true }));
    }
    this.scheduleDetect();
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

  /* ------------------------------------------------------------------ */
  /* SFTP                                                               */
  /* ------------------------------------------------------------------ */

  sftpRequest(op, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) {
        reject(new Error('当前标签页未连接'));
        return;
      }
      const id = `sftp_${++this.sftpSeq}_${Date.now().toString(36)}`;
      const timer = setTimeout(() => {
        this.sftpPending.delete(id);
        reject(new Error('SFTP 请求超时'));
      }, SFTP_TIMEOUT_MS);
      this.sftpPending.set(id, { resolve, reject, timer });
      const sent = this.send({ type: 'sftp', ...params, op, id });
      if (!sent) {
        clearTimeout(timer);
        this.sftpPending.delete(id);
        reject(new Error('当前标签页未连接'));
      }
    });
  }

  handleSftp(msg) {
    const pending = this.sftpPending.get(msg.id);
    if (!pending) return;
    this.sftpPending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.ok) pending.resolve(msg);
    else pending.reject(new Error(msg.error || 'SFTP 操作失败'));
  }

  _rejectPending(reason) {
    const message = reason || '连接已关闭';
    for (const pending of this.sftpPending.values()) {
      clearTimeout(pending.timer);
      try {
        pending.reject(new Error(message));
      } catch {
        /* ignore */
      }
    }
    this.sftpPending.clear();
  }

  sftpRealpath(path = '.') {
    return this.sftpRequest('realpath', { path });
  }

  sftpList(path = '.') {
    return this.sftpRequest('list', { path });
  }

  sftpDownload(path) {
    return this.sftpRequest('download', { path });
  }

  sftpUpload(path, data) {
    let payload = data;
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      return data
        .arrayBuffer()
        .then((buffer) =>
          this.sftpRequest('upload', {
            path,
            data: this.bytesToBase64(new Uint8Array(buffer)),
          })
        );
    }
    if (data instanceof ArrayBuffer) {
      payload = this.bytesToBase64(new Uint8Array(data));
    } else if (ArrayBuffer.isView(data)) {
      payload = this.bytesToBase64(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      );
    } else if (typeof data !== 'string') {
      return Promise.reject(new Error('上传数据必须是 base64、ArrayBuffer、Uint8Array 或 Blob'));
    }
    return this.sftpRequest('upload', { path, data: payload });
  }

  sftpMkdir(path) {
    return this.sftpRequest('mkdir', { path });
  }

  sftpRemove(path) {
    return this.sftpRequest('remove', { path });
  }

  sftpRename(from, to) {
    return this.sftpRequest('rename', { from, to });
  }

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
  setAgentStatus(payload) {
    const info = {};
    for (const part of String(payload || '').split(':')) {
      const idx = part.indexOf('=');
      if (idx > 0) info[part.slice(0, idx)] = part.slice(idx + 1);
    }

    // state=clear：agent 退出，把自己在终端上留下的记录抹掉
    if (info.state === 'clear') {
      this.agentReportAt = 0;
      if (this.agent && this.agent.source === 'osc') this.applyAgent({ kind: '', state: 'unknown' });
      return;
    }

    /*
     * hermes 用的状态名是 error，我们内部叫 errored。
     * 其它（idle/working/done/blocked）一致。
     */
    const rawState = info.state || 'working';
    const state = rawState === 'error' ? 'errored' : rawState;
    /*
     * 注意：info.app 是 "hermes" 这类程序名，不是 agent 类型。
     * 以前把它当 kind 用，结果标签显示成 "hermes"。这里按 app 映射成 kind。
     */
    const app = info.app || 'hermes';
    const kind = labelFor(app) ? app : 'hermes';
    // msg 是 base64，解码后当提示文字
    let message = '';
    if (info.msg) {
      try {
        const binary = atob(info.msg);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        message = new TextDecoder('utf-8').decode(bytes);
      } catch {
        /* base64 坏了就当没有 */
      }
    }
    this.agentReportAt = Date.now();
    /*
     * 状态防抖：hermes 在工具调用之间会频繁上报 working ↔ done，
     * 每次切换都会让右上角图标和整个窗格重渲染，看着在闪。
     *
     * 规则：
     *   - 状态没变：直接忽略（连 applyAgent 都不进）
     *   - 变成 working：立即生效（干活要马上看到）
     *   - working → done：等一小会儿确认真的停了，否则不上报
     *   - 其它状态：立即生效
     */
    const prev = this.agent ? this.agent.state : '';
    /*
     * 重复上报同一状态：忽略。
     * 但如果状态是 working，还得顺手取消挂起的 done ——
     * 否则 working→done(挂起)→working 会让那个 done 定时器到点后
     * 发现 agent 还是 working 就跳过，看似没问题，
     * 可万一下次真完成了，残留的定时器会误判。这里主动清掉更安全。
     */
    if (prev === state) {
      if (state === 'working') clearTimeout(this._doneSettle);
      return;
    }
    if (state === 'done' && prev === 'working') {
      clearTimeout(this._doneSettle);
      this._doneSettle = setTimeout(() => {
        if (this.disposed || !this.agent || this.agent.state !== 'working') return;
        this.applyAgent({
          kind,
          label: labelFor(kind) || kind,
          state: 'done',
          source: 'osc',
          message,
          evidence: info.kind ? { ruleId: `osc7501:${info.kind}`, lines: [] } : null,
        });
      }, 1200);
      return;
    }
    // 状态又变回 working 了：取消挂起的 done
    clearTimeout(this._doneSettle);
    this.applyAgent({
      kind,
      label: labelFor(kind) || kind,
      state,
      source: 'osc',
      message,
      // blocked 时 hermes 会带 kind（permission/question/auth），用来提示"在等你什么"
      evidence: info.kind ? { ruleId: `osc7501:${info.kind}`, lines: [] } : null,
    });
  }

  setAgentState(state, app, source = 'osc', msg = '') {
    this.applyAgent({
      kind: app,
      label: labelFor(app) || app,
      state,
      source,
      message: msg,
      evidence: null,
    });
  }

  applyServerAgent(agent) {
    if (!agent) return;
    const kind = agent.kind || agent.app || 'agent';
    this.applyAgent({
      kind,
      label: agent.label || labelFor(kind) || 'Agent',
      state: agent.state || 'unknown',
      source: agent.source || 'server',
      message: agent.message || agent.msg || '',
      evidence: agent.evidence || null,
    });
  }

  applyAgent(agent) {
    const state = agent.state || 'unknown';
    const hadAgent = Boolean(this.agent);
    if (agent.kind && this.agent && this.agent.kind !== agent.kind) this.agentLabelOverride = '';

    if (!agent.kind || state === 'unknown') {
      this.agent = null;
      this.agentViewed = this._isActive();
      this._update({ agent: null, agentViewed: this.agentViewed });
      // 窗格里没有 agent 了：从汇总里摘掉
      if (this.paneId) clearLiveAgent(this.paneId);
      if (hadAgent && this.lastAgentKey !== 'unknown') {
        this.lastAgentKey = 'unknown';
        this.send({ type: 'agent-status', state: 'unknown', kind: '', source: 'screen' });
      }
      return;
    }

    this.agentViewed = this._isActive();
    this.agent = {
      kind: agent.kind,
      label: this.agentLabelOverride || agent.label || labelFor(agent.kind) || agent.kind,
      state,
      stateLabel: STATE_LABEL[state] || state,
      source: agent.source || 'screen',
      message: agent.message || '',
      evidence: agent.evidence || null,
      at: Date.now(),
    };
    this._update({ agent: this.agent, agentViewed: this.agentViewed });

    /*
     * 汇总到 store，供 Ctrl+K 面板读取。
     * 只有 OSC 上报的才算数 —— 那是 agent 自己说的；
     * 屏幕猜测的状态不往汇总里塞，避免面板里出现假数据。
     */
    if (this.agent.source === 'osc') this._notifyLiveAgent();

    const key = `${state}:${this.agent.kind}:${this.agent.source}:${
      this.agent.evidence && this.agent.evidence.ruleId ? this.agent.evidence.ruleId : ''
    }`;
    if (key !== this.lastAgentKey) {
      const prevState = this.lastAgentKey ? this.lastAgentKey.split(':')[0] : '';
      this.lastAgentKey = key;
      this.sendAgentStatus();
      /*
       * 状态跃迁时在本窗格底部弹一条浮条。
       * 只有 OSC 7501 上报的跃迁才提示（source === 'osc'）—— 那是 agent
       * 自己说的，可信；屏幕猜测的跃迁提示多了会烦人。
       *
       * working → done：干完了，最值得提示
       * → blocked：在等你确认
       * → errored：出错了
       */
      if (this.agent.source === 'osc' && prevState !== state) {
        const name = this.agent.label || this.agent.kind;
        if (state === 'done' && prevState === 'working') {
          this._paneNotice('finished', `${name} 干完了`, this.agent.message || '');
          /*
           * done 是个「瞬时」状态：用户看到"已完成"之后应该回到空闲。
           * 保留 done 一会儿（30 秒）再转 idle，否则状态点一闪就没了。
           */
          clearTimeout(this._doneTimer);
          this._doneTimer = setTimeout(() => {
            if (this.disposed || !this.agent || this.agent.state !== 'done') return;
            this.applyAgent({ ...this.agent, state: 'idle' });
          }, 30000);
        } else if (state === 'blocked') {
          this._paneNotice('blocked', `${name} 在等你确认`, this.agent.message || '');
        } else if (state === 'errored') {
          this._paneNotice('errored', `${name} 出错了`, this.agent.message || '');
        }
      }
    }
  }

  /**
   * 把当前 agent 状态推到 store，供 Ctrl+K 表格汇总。
   *
   * 两条数据来源合并：
   *   - 状态：OSC 7501（agent 自己报的，最准）
   *   - profile 名：用户敲的命令（因为 OSC 不带 profile）
   *
   * 两者都没有就不推 —— 面板里不会出现没意义的行。
   */
  _notifyLiveAgent() {
    if (!this.paneId) return;
    const profile = this.agentProfile || '';
    const state = this.agent ? this.agent.state : '';
    // 既没状态也没 profile 名，就不占表格一行
    if (!profile && !state) {
      clearLiveAgent(this.paneId);
      return;
    }
    setLiveAgent(this.paneId, {
      profile: profile || this.agent.kind || 'hermes',
      label: profile || (this.agent && this.agent.label) || 'hermes',
      state: state || 'idle',
      stateLabel: STATE_LABEL[state] || state || '空闲',
      message: (this.agent && this.agent.message) || '',
      host: (this.session && this.session.host) || '',
      username: (this.session && this.session.username) || '',
      paneName: (this.session && this.session.name) || '',
      paneId: this.paneId,
    });
  }

  /** 在当前窗格底部弹一条可关闭的提示浮条。 */
  _paneNotice(kind, text, detail) {
    try {
      if (typeof this.onNotice === 'function') {
        this.onNotice({ kind, text, detail });
        return;
      }
      // 没有回调就直接写进 store（store 的 notice 是按 paneId 存的）
      if (typeof this.paneId === 'string' && this.paneId) {
        showAgentNotice(this.paneId, { kind, text, detail });
      }
    } catch {
      /* 提示失败不影响终端 */
    }
  }

  sendAgentStatus() {
    if (!this.agent) return;
    this.send({
      type: 'agent-status',
      state: this.agent.state,
      kind: this.agent.kind,
      label: this.agent.label,
      source: this.agent.source,
      message: this.agent.message,
      evidence: this.agent.evidence
        ? {
            ruleId: this.agent.evidence.ruleId,
            lines: (this.agent.evidence.lines || []).slice(-4),
          }
        : null,
    });
  }

  setAgentLabel(label) {
    const next = String(label || '').trim();
    if (!this.agent || !next) return false;
    this.agentLabelOverride = next;
    this.agent = { ...this.agent, label: next };
    this._update({ agent: this.agent });
    this.sendAgentStatus();
    return true;
  }

  markViewed() {
    this.agentViewed = true;
    this._update({ agentViewed: true });
    if (this.agent && this.agent.state === 'done') {
      this.applyAgent({
        ...this.agent,
        state: 'idle',
        source: 'view',
        evidence: { ruleId: 'viewed', lines: [] },
      });
    }
  }

  scheduleDetect() {
    if (this.detectTimer || this.disposed) return;
    this.detectTimer = setTimeout(() => {
      this.detectTimer = null;
      this.detectAgent();
    }, 700);
  }

  detectAgent() {
    if (!this.term || this.disposed) return;
    const now = Date.now();
    // An OSC 7501 report from the agent (Herdr integration style) wins over
    // screen reading for a while, mirroring Herdr's behaviour.
    if (this.agent && this.agent.source === 'osc' && now - this.agentReportAt < OSC_AUTHORITY_MS) {
      return;
    }

    const viewed = this._isActive();
    this.agentViewed = viewed;
    const res = detectScreen({
      lines: this.readBottomLines(),
      title: this.dynamicTitle || '',
      prevKind: this.agent ? this.agent.kind : '',
      now,
    });
    if (!res) {
      if (this.agent && this.agent.source === 'screen') {
        this.applyAgent({ kind: '', state: 'unknown' });
      }
      return;
    }
    const next = applyTransition(this.agent ? this.agent.state : '', res, { viewed });
    this.applyAgent({ ...next, source: 'screen' });
  }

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
      this._zmodemQuietUntil = Date.now() + 1500;
      this.setZmodem(false);
      this.focus();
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
              const Z = this.Zmodem || window.Zmodem;
              const body = chunks.length ? chunks : payloads;
              if (Z && Z.Browser && typeof Z.Browser.save_to_disk === 'function') {
                Z.Browser.save_to_disk(body, details.name);
                this._notify(`ZMODEM 已接收 ${details.name}（${details.size} 字节）`);
              } else {
                this._notify('ZMODEM 接收失败：浏览器端 ZMODEM 不可用');
              }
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
                this._zmodemQuietUntil = Date.now() + 1500;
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
     * 桌面版（Electron）里直接弹原生「选择文件」对话框：ZMODEM 检测不是用户
     * 手势，网页 file input 打不开，只有主进程的原生对话框可靠。
     * 浏览器里退回到下方工具条的「选择文件…」按钮。
     */
    const picker = typeof window !== 'undefined' ? window.__mysshFiles : null;
    if (picker && picker.active && typeof picker.pick === 'function') {
      this.setZmodem(true, 'ZMODEM 上传：正在选择文件…', true);
      Promise.resolve(picker.pick())
        .then((result) => {
          if (this.disposed || this.zsession !== zsession) return;
          if (!result || !result.ok || !result.files || !result.files.length) {
            this.cancelZmodem();
            return;
          }
          const files = result.files.map(
            (file) => new File([file.data], file.name, { lastModified: file.mtime || Date.now() })
          );
          this.sendZmodemFiles(files);
        })
        .catch(() => this.cancelZmodem());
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
    this._zmodemQuietUntil = Date.now() + 1500;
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
    this.focus();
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
   * Ctrl+V 智能粘贴：
   *   - 剪贴板是文件 → 上传到服务器 /tmp，并把远端路径打进终端
   *   - 剪贴板是普通文字 → 直接粘贴
   *   - 剪贴板是很长的文字 → 存成服务器 /tmp 下的 .txt，并提示路径（避免刷屏）
   */
  async smartPaste() {
    const clip = typeof window !== 'undefined' ? window.__mysshClip : null;
    if (!clip || !clip.active) {
      await this.pasteClipboard();
      return;
    }
    let data;
    try {
      data = await clip.read();
    } catch {
      await this.pasteClipboard();
      return;
    }
    const files = (data && data.files) || [];
    if (files.length) {
      await this.uploadClipboardFiles(files);
      return;
    }
    const text = (data && data.text) || '';
    if (!text.trim()) return;
    const lines = text.split('\n').length;
    if (text.length > LARGE_PASTE_CHARS || lines > LARGE_PASTE_LINES) {
      await this.saveClipboardText(text, lines);
      return;
    }
    if (this.term && !this.disposed) this.term.paste(text);
  }

  async uploadClipboardFiles(files) {
    const uploaded = [];
    for (const file of files) {
      try {
        const target = await this.uploadLocalFileToTmp(file);
        uploaded.push(target);
        this._notify(`已上传 ${file.name} → ${target}`);
      } catch (err) {
        this._notify(`上传 ${file.name} 失败：${err.message}`);
      }
    }
    if (!uploaded.length) return;
    this.writeLine(`\x1b[36m[已上传到服务器] ${uploaded.join('  ')}\x1b[0m`);
    /*
     * 贴在输入行前面加 # 当注释，然后自动回车把它执行掉：
     * 注释不会运行任何东西，回显出来当记录，用户拿到一个干净的提示符。
     */
    this.pasteAsComment(`# ${uploaded.join(' ')}`);
  }

  /** 把本地文件分块传到服务器 /tmp，返回远端路径 */
  async uploadLocalFileToTmp(file) {
    const clip = window.__mysshClip;
    const listing = await this.sftpRequest('list', { path: '/tmp' }).catch(() => null);
    const taken = new Set(((listing && listing.entries) || []).map((e) => e.name));
    let target = `/tmp/${file.name}`;
    let n = 1;
    while (taken.has(target.slice(5))) target = `/tmp/${n++}-${file.name}`;

    const uploadId = `clip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await this.sftpRequest('write-open', { path: target, uploadId });
    try {
      let offset = 0;
      for (;;) {
        const chunk = await clip.readChunk(file.path, offset, CLIP_CHUNK);
        if (!chunk || !chunk.ok) throw new Error((chunk && chunk.error) || '读取本地文件失败');
        if (chunk.read > 0) await this.sftpRequest('write-chunk', { uploadId, data: chunk.data });
        offset += chunk.read;
        if (chunk.eof || chunk.read === 0) break;
      }
      await this.sftpRequest('write-close', { uploadId });
      return target;
    } catch (err) {
      await this.sftpRequest('write-close', { uploadId }).catch(() => {});
      throw err;
    }
  }

  /** 大段文字写成服务器 /tmp 下的 txt，只在终端里给出说明和路径 */
  async saveClipboardText(text, lines) {
    const name = `paste-${Date.now().toString(36)}.txt`;
    const target = `/tmp/${name}`;
    const uploadId = `paste_${Date.now().toString(36)}`;
    const bytes = new TextEncoder().encode(text);
    await this.sftpRequest('write-open', { path: target, uploadId });
    try {
      for (let i = 0; i < bytes.length; i += CLIP_CHUNK) {
        const slice = bytes.subarray(i, i + CLIP_CHUNK);
        await this.sftpRequest('write-chunk', { uploadId, data: base64FromBytes(slice) });
      }
      await this.sftpRequest('write-close', { uploadId });
    } catch (err) {
      await this.sftpRequest('write-close', { uploadId }).catch(() => {});
      this._notify(`保存大段文字失败：${err.message}`);
      return;
    }
    const note = `[已把 ${lines} 行文字保存到服务器 ${target}]`;
    this.writeLine(`\x1b[36m${note}\x1b[0m`);
    this._notify(`大段文字已保存到 ${target}`);
    // 同样加注释前缀，并自动回车，把提示符还给用户
    this.pasteAsComment(`# ${target}`);
  }

  /**
   * 把一行注释贴到输入行并自动回车：
   * shell 把 # 开头的整行当注释，不会有任何副作用，
   * 回显留在屏幕当记录，用户直接得到一个新的提示符。
   */
  pasteAsComment(line) {
    if (!this.term || this.disposed) return;
    /*
     * agent 的 TUI 输入框不认 # 注释：自动回车会把整行当成消息发过去，
     * 所以这类窗格只在屏幕上留一行说明，不往远端发任何东西。
     */
    const name = String((this.session && this.session.name) || '');
    if (/^hermes-/.test(name)) {
      // 不写进终端画面：TUI 会重绘，写进去只会把画面搞乱
      this._notify(`文件在服务器 ${line.replace(/^#\s*/, '')}（agent 窗格不自动发送）`);
      return;
    }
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
