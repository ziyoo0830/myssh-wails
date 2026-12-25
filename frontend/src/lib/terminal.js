import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { CanvasAddon } from '@xterm/addon-canvas';
import { WebglAddon } from '@xterm/addon-webgl';
import { themeOf, TUI_PALETTES } from './themes.js';
import {
  getState,
  getTerminal,
  updateTab,
  toast,
  confirm as confirmDialog,
  prompt as promptDialog,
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
  /*
   * 默认回滚行数。
   *
   * xterm 每行约 2–4 KB（字符 + 属性 + 换行索引），
   * 3500 行 ≈ 7–14 MB/窗格。原来单窗格给 3500 行，
   * 四个窗格合计能吃掉 30 MB 以上，是渲染进程内存的大头。
   *
   * 1200 行足够日常回看（约 40 屏），用户需要更多可以自己设。
   * 多窗格时再压一档，因为总内存是窗格数乘出来的。
   */
  if (panes <= 1) return 1200;
  if (panes === 2) return 1000;
  if (panes === 3) return 800;
  return 600;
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
  /*
   * 1. 先试浏览器原生 API。
   *    WebView2 里 navigator.clipboard 通常可用，但需要页面在
   *    焦点内、且用户刚有过交互（否则会抛 NotAllowedError）。
   */
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* 落到下面的 Go 兜底 */
  }
  /*
   * 2. 退到 Go 后端的 WriteClipboard。
   *
   * 为什么必须有这一层：上面那步在"页面失焦"或"用户刚点了别处"
   * 时会抛异常（浏览器安全策略要求用户手势）。终端里选文字
   * 然后按 Ctrl+C 恰好可能不满足这个条件，于是复制失败。
   * Go 走的是 Win32 剪贴板 API，没有这些限制。
   */
  try {
    const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;
    if (app && typeof app.WriteClipboard === 'function') {
      await app.WriteClipboard(value);
      return true;
    }
  } catch {
    /* 走完所有路径都失败，交给调用方提示 */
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
    // canvas/webgl addon 的位图由 term.dispose() 释放，这里只断开引用
    this.canvasAddon = null;
    this.webglAddon = null;
    // 实际生效的渲染器：webgl / canvas / dom（诊断用）
    this.renderer = 'dom';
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
      theme: this._initialTheme(),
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
    /*
     * 诊断：把 Ctrl+C 时的选区状态写进日志。
     * 排查完可以删掉。
     */
    if (isCopyChord) {
      try {
        const app = window.go && window.go.main && window.go.main.App;
        if (app && typeof app.LogFrontend === 'function') {
          app.LogFrontend({
            level: 'info',
            message:
              '[COPY-DIAG] ctrl+c 触发 term=' + Boolean(this.term) +
              ' hasSel=' + Boolean(this.term && this.term.hasSelection()) +
              ' selLen=' + (this.term && this.term.hasSelection() ? this.term.getSelection().length : 0),
          }).catch(() => {});
        }
      } catch {
        /* ignore */
      }
    }
    if (isCopyChord && this.term && this.term.hasSelection()) {
        event.preventDefault();
        event.stopPropagation();
        this.copySelection();
        return false; // 不把 \x03 发给远端
      }

      /*
       * Alt 系列应用级快捷键必须在这里拦下，否则 xterm 会把它们
       * 转成 ESC 前缀序列发给远端 shell。
       *
       * 症状：终端里按 Alt+T 没反应（背景色不变），
       * 因为按键变成了 "\x1bt" 进了 shell。
       * 首页（欢迎页）没有 xterm，所以那里正常。
       *
       * 返回 false = xterm 不处理这次按键；
       * 事件继续冒泡到 document，由 shortcuts.js 的全局处理器接手。
       */
      if (!event.altKey || event.ctrlKey || event.metaKey) return true;

      // Alt+数字：切窗格（xterm 层自己处理）
      if (/^Digit[1-9]$/.test(event.code)) {
        const index = Number(event.code.slice(5));
        if (typeof this.onAltDigit === 'function') this.onAltDigit(index);
        return false;
      }

      // Alt+T / Alt+H：交给 shortcuts.js 的全局处理器
      if (event.code === 'KeyT' || event.code === 'KeyH') return false;

      return true;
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
     * 渲染器三级回落：WebGL → Canvas → DOM。
     *
     * WebGL：字符渲染交给 GPU，CPU 占用最低（xterm 官方推荐）。
     *        但远程桌面（RDP）、虚拟机、老显卡上拿不到 WebGL context，
     *        必须运行时探测，不能假定可用。
     * Canvas：CPU 逐格绘制，比 DOM 好得多，但比 WebGL 重。
     * DOM：最后兜底，上万个节点，只在前面两级都失败时用。
     */
    const noCanvas = Boolean(
      typeof window !== 'undefined' && window.__mysshFlags && window.__mysshFlags.noCanvas
    );
    this.renderer = 'dom';
    if (!noCanvas) {
      // 先试 WebGL：构造时不会抛，真正的失败发生在 loadAddon 里
      // （它会尝试创建 context）。所以这里 try 住 loadAddon。
      try {
        const webgl = new WebglAddon();
        // context 丢失（驱动崩溃、GPU 重置）时自动退回 Canvas，
        // 否则整个终端会变成一片空白。
        webgl.onContextLoss(() => {
          try {
            webgl.dispose();
          } catch {
            /* ignore */
          }
          this.renderer = 'canvas-fallback';
          try {
            this.canvasAddon = new CanvasAddon();
            term.loadAddon(this.canvasAddon);
          } catch {
            this.renderer = 'dom-fallback';
          }
        });
        term.loadAddon(webgl);
        this.webglAddon = webgl;
        this.renderer = 'webgl';
      } catch (err) {
        // WebGL 不可用（RDP/虚拟机/老显卡），退到 Canvas
        try {
          this.canvasAddon = new CanvasAddon();
          term.loadAddon(this.canvasAddon);
          this.renderer = 'canvas';
        } catch (err2) {
          this.canvasAddon = null;
          this.renderer = 'dom';
          if (typeof console !== 'undefined') {
            console.warn('[myssh] WebGL/Canvas 均不可用，回退 DOM：', err2 && err2.message);
          }
        }
        if (typeof console !== 'undefined') {
          console.warn('[myssh] WebGL 不可用，回退 Canvas：', err && err.message);
        }
      }
    }
    if (typeof console !== 'undefined') {
      console.info('[myssh] 渲染器：', this.renderer);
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
        // COPY-DIAG：记录剪贴板写入结果
        try {
          const app2 = window.go && window.go.main && window.go.main.App;
          if (app2 && typeof app2.LogFrontend === 'function') {
            app2.LogFrontend({
              level: 'info',
              message: '[COPY-DIAG] writeClipboard ok=' + ok + ' len=' + text.length,
            }).catch(() => {});
          }
        } catch {
          /* ignore */
        }
            if (ok) this._notify(`已从远端复制 ${text.length} 个字符`);
          });
        }
      } catch {
        /* base64 坏了就忽略，不影响终端 */
      }
      return true;
    });

    this.installZmodem();
    /*
     * 窗口重新获得焦点时自动把焦点还给终端。
     * 解决 Alt+Tab 切回来后必须鼠标点一下才能输入的问题。
     */
    this.installWindowFocusRestore();

    term.onData((data) => {
      if (this.zsession) return;

      /*
       * sz / rz 透明降级。
       *
       * 用户敲 sz/rz 时，先看服务器装没装 lrzsz：
       *   装了   → 原样发出去，走 ZMODEM（SecureCRT 兼容路径）
       *   没装   → 自己截下来，用 SSH 通道做等价操作
       *
       * 为什么要自己跟踪输入行：
       *   onData 只给到单个按键，而判断命令需要整行。
       *   这里维护一个 _lineBuf，回车时检查它。
       *   只有"整行以 sz/rz 开头"才拦截，避免误伤
       *   `echo rz`、`grep sz` 这类普通命令。
       */
      if (this._trackInputLine(data)) return;

      /*
       * 命令广播：如果当前窗格在广播目标里，把这段输入
       * 也发给其它被选中的窗格。
       *
       * 为什么要排除自己：this.send 已经发出去了，
       * 再遍历一遍会把同一段输入发两次，屏幕上就出现
       * "llss" 这种重复字符。
       */
      const targets = getState().broadcastTargets;
      if (targets && targets.size && targets.has(this.paneId)) {
        for (const paneId of targets) {
          if (paneId === this.paneId) continue;
          const peer = getTerminal(paneId);
          if (peer && !peer.disposed && typeof peer.sendInput === 'function') {
            peer.sendInput(data);
          }
        }
      }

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
     * 和 Electron 版逐行一致（那边实测 sz/rz 正常）。
     *
     * sentry 会把「判断为非 ZMODEM」的字节交回这里。但有一个坑：
     * zmodem.js 在解析出会话之前，会先把原始的 ZRQINIT/ZRINIT 头
     * 交出来 —— 那个头本身就是 "**" + ZDLE 开头。如果直接写终端，
     * 屏幕上就会闪一下 "**B0..."。
     *
     * 所以这里要扣住疑似帧头的字节，等 150ms：
     *   - 期间 on_detect 触发 → discardZmodemHold 丢掉（它是协议数据）
     *   - 没有触发 → releaseZmodemHold 吐出来（是普通文本）
     *
     * 注意这里用 Array 而不是 Uint8Array：Array 有 concat，
     * Uint8Array 没有。之前用 Uint8Array 调 .concat 抛 TypeError，
     * 被扣住的字节永久丢失，提示符就断成 "y3138@de"。
     */
    if (Date.now() < this._zmodemQuietUntil) {
      bytes = this.stripZmodemNoise(bytes);
      if (!bytes.length) return;
    }

    const pending = this._zhold ? this._zhold.concat(bytes) : bytes;
    const looksLikeHeader = (list) => {
      for (let i = 0; i + 2 < list.length; i += 1) {
        if (list[i] === 42 && list[i + 1] === 42 && list[i + 2] === 24) return true;
      }
      // 签名可能被切在两个包之间：尾部还是 "*" 或 "*\x18" 就先扣着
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
   * 断线自动重连。
   *
   * 所有会话都自动重连（不再只限带 startCommand 的保活型会话）：
   * 服务器重启、网络抖动、NAT 超时都会导致 SSH 断开，
   * 让用户手动点重连太麻烦，而且很多人根本不知道该点哪里。
   *
   * 策略和后端 ReconnectPolicy 一致：最多 5 次，间隔 1/2/4/8/15 秒
   * （指数退避，封顶 15 秒）。用指数退避是为了在服务器真的挂了时
   * 不要疯狂重试把日志刷满。
   */
  /* ---------------- sz / rz 透明降级 ---------------- */

  /*
   * 跟踪用户正在输入的那一行，判断是不是 sz/rz 命令。
   *
   * 返回值：true 表示这一行已经被我们自己处理了，不要再发给服务器。
   *
   * 只处理最简单的形式：行首就是 sz 或 rz（前面允许空白）。
   * 下面这些都不拦：
   *   echo sz        （sz 不是命令，是参数）
   *   grep sz file   （同上）
   *   my_sz_tool     （不是 sz）
   *   sudo sz file   （交给 sudo，它有自己的行为）
   *
   * 宁可漏拦也不要误拦：漏拦的结果是用户看到 command not found，
   * 误拦的结果是用户的正常命令被吞掉，后者严重得多。
   */
  _trackInputLine(data) {
    if (typeof data !== 'string' || !data) return false;

    // 回车：检查整行
    if (data.includes('\r') || data.includes('\n')) {
      const line = this._lineBuf || '';
      this._lineBuf = '';
      return this._maybeHandleTransfer(line);
    }

    // 退格：删掉一个字符
    if (data === '\x7f' || data === '\b') {
      if (this._lineBuf) this._lineBuf = this._lineBuf.slice(0, -1);
      return false;
    }

    // Ctrl+C / Ctrl+D / 方向键等控制序列：清空缓冲，不跟踪
    if (data.length === 1 && data.charCodeAt(0) < 32) {
      this._lineBuf = '';
      return false;
    }
    if (data.startsWith('\x1b')) {
      // 转义序列（方向键、Home/End 等）会移动光标，行内容不可信
      this._lineBuf = '';
      return false;
    }

    // 普通字符：追加到当前行
    this._lineBuf = (this._lineBuf || '') + data;
    return false;
  }

  /*
   * 判断一行是不是 sz/rz，是的话自己处理掉。
   *
   * 返回 true 表示已接管，调用方不要把这行发给服务器。
   */
  _maybeHandleTransfer(rawLine) {
    const line = String(rawLine || '').trim();
    if (!line) return false;

    const m = line.match(/^(sz|rz)(?:\s+(.*))?$/);
    if (!m) return false;

    const cmd = m[1];
    const args = (m[2] || '').trim();

    /*
     * 异步检查服务器是否装了 lrzsz。
     *
     * 这里不能阻塞 onData（会卡住整个终端输入），
     * 所以先接管、再异步判断，判断完决定走哪条路。
     */
    this._handleTransfer(cmd, args).catch((err) => {
      this.writeLine('\x1b[1;31m[' + cmd + '] 处理失败：' + (err && err.message ? err.message : err) + '\x1b[0m');
    });
    return true;
  }

  /*
   * 真正执行 sz/rz。
   *
   * 分支：
   *   服务器装了 lrzsz → 把这行原样发回去，走 ZMODEM
   *   没装            → 用 SSH 通道自己实现
   */
  async _handleTransfer(cmd, args) {
    const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;

    // 缓存检测结果：一个会话只查一次，避免每次敲 sz 都有 200ms 延迟
    let lrzsz = this._lrzszCache;
    if (lrzsz === undefined) {
      if (app && typeof app.DetectLrzsz === 'function' && this.paneId) {
        try {
          lrzsz = await app.DetectLrzsz({ paneId: this.paneId });
        } catch {
          lrzsz = null;
        }
      } else {
        lrzsz = null;
      }
      this._lrzszCache = lrzsz;
    }

    const hasLrzsz = Boolean(lrzsz && lrzsz.installed);

    /*
     * 服务器装了：原样发出去，走原来的 ZMODEM 流程。
     *
     * 注意要把整行 + 回车一起发，因为我们在 onData 里
     * 已经把这行拦下来了，服务器还没收到。
     */
    if (hasLrzsz) {
      if (this.ws && this.ws.readyState === 1) {
        /*
         * 先发 Ctrl-U 擦掉 shell 行缓冲，再发完整命令。
         *
         * 为什么会重复：终端是逐键发送的，用户敲 sz/rz 时每个字母
         * 都已经实时到服务器了；我们只在"回车那一刻"才拦截。
         * 所以服务器那边已经把 "rz" 收进 readline 缓冲。
         * 如果这时直接再发一遍 "rz\r"，服务器收到 "rzrz"，
         * bash 报 "rzrz: 未找到命令" —— 就是之前那个 bug。
         *
         * Ctrl-U (0x15) 是 readline 的 unix-line-discard：清空当前行。
         * 擦干净后再发，服务器看到的就是干净的一行。
         */
        this.send({ type: 'input', data: '\x15' });
        this.send({ type: 'input', data: (cmd + (args ? ' ' + args : '')) + '\r' });
      }
      return;
    }

    // 没装：走降级通道
    if (!app) {
      this.writeLine('\x1b[1;31m[' + cmd + '] 服务器未安装 lrzsz，且本地功能不可用。\x1b[0m');
      return;
    }

    if (cmd === 'sz') {
      await this._fallbackDownload(args);
    } else {
      await this._fallbackUpload(args);
    }
  }

  /*
   * sz 的降级实现：从远端下载文件。
   *
   * 参数形式：
   *   sz               → 弹框让用户输入路径
   *   sz file.txt      → 直接下载这个文件
   *   sz a.txt b.txt   → 依次下载多个
   */
  async _fallbackDownload(args) {
    const app = window.go && window.go.main && window.go.main.App;
    if (!app || typeof app.DownloadFileFromPane !== 'function') {
      this.writeLine('\x1b[1;31m[sz] 下载功能不可用（后端未就绪）。\x1b[0m');
      return;
    }

    let paths = args ? args.split(/\s+/).filter(Boolean) : [];

    /*
     * 没给参数：弹框让用户输入远端路径。
     *
     * 为什么不用文件浏览器：
     *   prompt 更轻，而且用户通常知道要下载哪个文件。
     *   要做目录浏览的话，后端已经提供了 ListRemoteFiles，
     *   以后可以升级成图形选择器。
     */
    if (!paths.length) {
      let input = null;
      try {
        input = await promptDialog({
          title: '下载文件',
          message: '服务器未安装 lrzsz，将使用内置下载。\n请输入要下载的远端文件路径：',
          placeholder: '/path/to/file.txt',
          okLabel: '下载',
        });
      } catch {
        return;
      }
      if (!input || !String(input).trim()) {
        this.writeLine('\x1b[2m[sz] 已取消\x1b[0m');
        return;
      }
      paths = String(input).trim().split(/\s+/).filter(Boolean);
    }

    for (const remote of paths) {
      this.writeLine('\x1b[36m[sz] 正在下载 ' + remote + ' ...\x1b[0m');
      try {
        const res = await app.DownloadFileFromPane({ paneId: this.paneId, path: remote });
        if (res && res.ok) {
          this.writeLine(
            '\x1b[1;32m[sz] 已保存\x1b[0;32m ' + res.path + ' （' + res.bytes + ' 字节）\x1b[0m'
          );
        } else {
          this.writeLine('\x1b[1;31m[sz] 下载失败\x1b[0m');
        }
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          this.writeLine('\x1b[1;31m[sz] ' + msg + '\x1b[0m');
        }
      }

      /*
       * 全部下载完补一个回车，让 shell 回到新的一行提示符。
       *
       * 降级路径不涉及 ZMODEM 协议，远端 shell 一直是空闲的，
       * 所以可以直接发 —— 但也要延迟一点，等上面几行
       * writeLine 的内容先渲染完，否则回车会把光标
       * 打到提示文字中间。
       */
      setTimeout(() => {
        if (this.disposed) return;
        this.send({ type: 'input', data: '\r' });
      }, 150);
    }

  /*
   * rz 的降级实现：上传文件到远端当前目录。
   *
   * 复用已有的 UploadToPane（Ctrl+V 走的就是这条路），
   * 弹系统文件框选文件，然后走 SSH 的 cat > 通道。
   */
  async _fallbackUpload() {
    this.writeLine('\x1b[36m[rz] 服务器未安装 lrzsz，将使用内置上传。\x1b[0m');
    await this.uploadFilesToRemote();
  }

  scheduleReconnect() {
    if (this.disposed || this.manualClose) return;

    /*
     * 用户主动断开（disconnect）时 manualClose 已经置 true，
     * 上面那行会直接返回 —— 不会误重连。
     */

    if (this._reconnectAttempts >= 5) {
      this.writeLine('');
      this.writeLine('\x1b[1;31m[连接已断开] 自动重连 5 次均失败。\x1b[0m');
      this.writeLine('\x1b[33m           请检查网络和服务器状态，然后右键窗格选择「重新连接」或按 Ctrl+Shift+R。\x1b[0m');
      this.writeLine('');
      return;
    }

    const delay = Math.min(1000 * 2 ** this._reconnectAttempts, 15000);
    this._reconnectAttempts += 1;
    const sec = Math.round(delay / 1000);

    /*
     * 提示要足够醒目：用黄色而不是灰色。
     * 之前的灰色 \x1b[2m 在深色终端里几乎看不见，
     * 用户只会觉得"终端卡住了"而不知道在重连。
     */
    this.writeLine('');
    this.writeLine(
      `\x1b[1;33m[连接已断开]\x1b[0;33m 服务器无响应，${sec} 秒后自动重连` +
        `（第 ${this._reconnectAttempts}/5 次）\x1b[0m`
    );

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
    /*
     * raw 可能是对象（WailsSocket 直接传的，见 wails-socket.js 的 _emit）
     * 也可能是字符串（真正的 WebSocket、以及 Electron 版共用同一份代码）。
     * 对象就直接用，避免多走一轮 JSON.parse。
     */
    let msg = raw;
    if (typeof raw === 'string') {
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
    } else if (raw && typeof raw.data !== 'undefined') {
      // WebSocket 事件对象形态（{data: ...}）
      msg = raw.data;
      if (typeof msg === 'string') {
        try {
          msg = JSON.parse(msg);
        } catch {
          return;
        }
      }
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
      /*
       * 如果是重连成功（attempts > 0），在终端里留一行绿色提示。
       * 否则用户只看到屏幕上突然多出一堆输出，不知道发生了什么。
       */
      if (this._reconnectAttempts > 0) {
        this.writeLine(
          `\x1b[1;32m[已重新连接]\x1b[0;32m 第 ${this._reconnectAttempts} 次尝试成功。\x1b[0m`
        );
      }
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

  /**
   * 终端创建时的初始配色。
   *
   * 和 applyScheme() 用同一套判断：
   *   TUI 主题，或窗格自己按过 Alt+T → TUI_PALETTES[窗格配色或全局配色]
   *   其它情况 → COLOR_SCHEMES[会话配色]
   *
   * 抽成独立方法是因为构造 term 时 this.term 还不存在，
   * 没法调用 applyScheme()（它依赖 this.term）。
   */
  _initialTheme() {
    const settings = getState().settings || {};
    const name = this.schemeName();
    // 窗格自己设过配色时，重建后也要沿用，不能退回会话配色
    if (settings.theme === 'tui' || this.session.tuiScheme) {
      return TUI_PALETTES[name] || TUI_PALETTES.green;
    }
    return themeOf(name);
  }

  /**
   * 当前终端配色。
   *
   * 优先级（从高到低）：
   *   1. 窗格自己设的 tuiScheme —— 用户在这个窗格里按过 Alt+T
   *   2. 全局 tuiScheme 设置 —— 仅 tui 皮肤下生效
   *   3. 会话的 colorScheme —— 非 TUI 皮肤下用它
   *
   * 为什么窗格级优先：
   *   同一个窗口里开两个会话（比如一台测试机、一台生产机），
   *   用户希望一眼能区分 —— 生产机设成红色系、测试机绿色系。
   *   全局设置做不到这个。
   */
  schemeName() {
    const settings = getState().settings || {};

    /*
     * 窗格配色优先，和 theme 无关。
     *
     * 以前窗格配色只在 tui 皮肤下生效，其它皮肤下 Alt+T 仍然 toast
     * 「窗格配色:琥珀色」，屏幕却一点没变 —— 看起来就是快捷键失效。
     */
    const paneScheme = this.session.tuiScheme;
    if (paneScheme) return paneScheme;

    if (settings.theme === 'tui') return settings.tuiScheme || 'green';

    return this.session.colorScheme || 'traditional';
  }

  /**
   * 切皮肤时立即刷新配色（xterm 支持运行时改 theme）。
   *
   * 查表只看 schemeName() 给的是哪一类名字：
   *   窗格配色（Alt+T 设的）→ TUI_PALETTES[scheme]
   *   会话配色 → COLOR_SCHEMES[scheme].theme
   *
   * 以前这里按 settings.theme 分支，非 tui 皮肤下窗格配色永远被
   * 会话配色盖掉，Alt+T 就没有任何视觉效果。
   */
  applyScheme() {
    if (!this.term) return;
    const name = this.schemeName();
    const settings = getState().settings || {};

    let theme;
    if (settings.theme === 'tui' || this.session.tuiScheme) {
      theme = TUI_PALETTES[name] || TUI_PALETTES.green;
    } else {
      theme = themeOf(name);
    }
    this.term.options.theme = theme;
    /*
     * 宿主容器底色跟随终端背景。
     *
     * xterm 只把字符网格铺满，网格除不尽容器时右侧/底部会剩几像素，
     * 露出 .term-host 的 #000 底色 —— macos 配色（#1c1c1e）下就是一条黑缝。
     * .pane 一起涂，它是 .term-host 的父级，两层都得同色才不留边。
     *
     * 首次挂载时 element 可能还没进 DOM，延一帧重试一次。
     */
    const paintHost = (retry) => {
      const el = this.term && this.term.element;
      if (!el || !el.parentElement) {
        if (retry) requestAnimationFrame(() => paintHost(false));
        return;
      }
      if (!theme.background) return;
      el.parentElement.style.background = theme.background;
      const pane = el.closest('.pane');
      if (pane) pane.style.background = theme.background;
    };
    paintHost(true);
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
      // 回放是纯历史文本，直接交给 xterm 解码（它内部处理 UTF-8）。
      this.write(bytes);
      return;
    }

    /*
     * ZMODEM 数据流处理。
     *
     * 这里刻意和 Electron 版保持一致：无条件把整块交给 sentry.consume()，
     * 由 sentry 自己决定哪些字节该回终端、哪些是协议数据。
     *
     * 为什么不要自己判断签名（之前踩过的坑）：
     *   zmodem.js 的 Sentry 是一个完整的状态机，它内部有 _cache 用来
     *   处理"签名被切在块边界"的情况。一旦我们抢在它前面做签名判断，
     *   就会出两类问题：
     *     1. 只喂含签名的块 → 后续纯二进制数据块被当成普通输出写进
     *        终端，sentry 收不到，握手卡死、进度 0 B（sz/rz 卡住）；
     *     2. 扣住尾部字节等下一块 → 远端安静下来时这些字节永不输出，
     *        提示符被截断成 "y3138@de"。
     *
     * 正确的分工：handleData 只负责"把数据交给谁"，sentry 负责"怎么解析"。
     */
    if (this.sentry) {
      try {
        this.sentry.consume(bytes);
      } catch {
        /*
         * 解析抛异常不能拖垮终端：退回普通输出。
         * 这种情况一般意味着 zmodem.js 遇到了畸形数据，
         * 用户至少还能看到屏幕上的内容并继续操作。
         */
        this.write(this.decoder.decode(bytes, { stream: true }));
      }
      this.replayPending = false;
      return;
    }

    // 没有 zmodem.js（加载失败）：全部当普通输出，直接交给 xterm 解码
    this.write(bytes);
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
    /*
     * 诊断：把 zsession.type 打到日志里。
     *
     * rz（远端接收）时 zsession.type 应该是 'send'（远端发、本地收），
     * 但实测 rz 没被拦截，怀疑 type 值不是预期的字符串。
     * 这里记录原始值，排查完可以删掉。
     */
    try {
      const app = window.go && window.go.main && window.go.main.App;
      if (app && typeof app.LogFrontend === 'function') {
        app.LogFrontend({
          level: 'info',
          message: '[ZMODEM] type=' + String(zsession.type) + ' isUpload=' + isUpload,
        }).catch(() => {});
      }
    } catch {
      /* ignore */
    }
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
     * rz（远端接收）不再支持，直接中止并引导用户改用 Ctrl+V。
     *
     * 为什么去掉 rz：
     *   MySSH 的上传走独立 SSH session（cat > 文件），比 ZMODEM 更快更稳，
     *   也不依赖远端装 lrzsz。保留两套语义不同的上传入口只会让用户困惑。
     *
     * 用户习惯性敲 rz 时不能静默失败，必须中止会话并给出替代方案，
     * 否则远端会一直发 CCCCCCC 等应答，终端看起来像卡死。
     */
    this.cancelZmodem();

    /*
     * 延迟一点再打提示。
     *
     * cancelZmodem 发完 abort 序列后，远端 rz 还会吐出
     * "rz waiting to receive." 之类的内容，通常几十毫秒后才到。
     * 如果立刻写提示，会被远端这段回显盖掉或挤到上一行。
     * 等 200ms 让远端输出先落地，再用 \r + 清行重写整行。
     *
     * 标点一律用英文半角且不加空格：终端字体里全角标点占两格，
     * 和周围 ASCII 混排时看起来参差不齐；逗号后留空格又会在
     * 等宽字体里多出一个字符宽度的空隙，整行显得松散。
     * 行内除英文单词之间的自然间隔外不留多余空格。
     */
    setTimeout(() => {
      if (this.disposed || !this.term) return;
      this.write(
        '\r\x1b[2K\x1b[33m要上传文件,请在资源管理器里复制文件后按' +
          '\x1b[1;32mCtrl+V\x1b[0;33m,会直接传到远端当前目录.\x1b[0m\r\n'
      );
      /*
       * 再补一个回车，让远端 shell 重新画一次提示符。
       *
       * 提示信息是我们直接写进终端缓冲的，不是远端输出的，
       * 所以光标会停在提示文字下一行的行首 —— 看起来像"卡住了"。
       * 发一个空回车让 bash 打印新的 prompt，视觉上就干净收尾了。
       *
       * 200ms 后再发：此时 abort 已经生效、rz 已退出，
       * 这个回车才会被 shell 吃到而不是喂给 rz。
       */
      setTimeout(() => {
        if (this.disposed) return;
        this.send({ type: 'input', data: '\r' });
      }, 200);
    }, 200);

    // 不再弹 toast：终端里已经有提示，弹框是重复信息且打断操作。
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
      /*
       * 在终端里留一行下载记录，而不是只弹 toast。
       *
       * 为什么：toast 3 秒就消失，用户回头想找"刚才存到哪了"
       * 就找不到了。终端里留一行可以往上翻。
       * 同时避免刷屏：格式固定、单行、颜色低调。
       */
      this.writeLine(
        '\x1b[2m[已保存] ' + res.path + '（' + res.bytes + ' 字节）\x1b[0m'
      );

      /*
       * 补一个回车，让 shell 重新画提示符。
       *
       * 背景：sz 结束时远端 shell 通常已经回到提示符，
       * 但如果 lrzsz 因为某些原因没有自动换行（或者我们
       * 上面刚往终端写了内容把光标留在了行中），
       * 用户会看到一个"卡住"的画面 —— 光标停在提示符后面
       * 却没换行，敲字会接在提示符同一行上。
       *
       * 延迟 150ms：等 ZMODEM 会话完全收尾（远端把最后的
       * 协议字节发完），否则这个回车可能被当成协议数据。
       */
      setTimeout(() => {
        if (this.disposed) return;
        this.send({ type: 'input', data: '\r' });
      }, 150);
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

  /*
   * 窗口重新获得焦点时，把焦点还给终端。
   *
   * 问题：Alt+Tab 切回 MySSH 后，键盘输入没反应，必须用鼠标
   * 点一下终端才行。原因是 WebView2 在窗口失焦时把 DOM 焦点
   * 交还给了系统；切回来时焦点落在 document.body，
   * 而不是 xterm 的隐藏输入框，键盘事件到不了终端。
   *
   * 为什么用 _restoreFocus 而不是直接 focus()：
   *   窗口刚获得焦点的那一瞬间，WebView2 可能还在处理
   *   WM_ACTIVATE，立即调 focus() 会被覆盖掉。
   *   _restoreFocus 会在 0/80/250/600/1200ms 各试一次。
   *
   * 只在"当前窗格活跃"时才抢焦点：用户可能切到了另一个窗格，
   * 那个窗格的组件会自己处理，这里不该插手。
   */
  installWindowFocusRestore() {
      if (this._focusRestoreInstalled || typeof window === 'undefined') return;
      this._focusRestoreInstalled = true;

      /*
       * 上报「聚焦窗格中心」的屏幕坐标。
       *
       * 后端要用它来模拟点击恢复焦点。多窗格时如果点错窗格，
       * 焦点会跑到别的窗格上，比不恢复还糟 ——
       * 所以必须让前端告诉后端"该点哪儿"。
       *
       * 坐标换算：getBoundingClientRect 给的是 CSS 像素，
       * Windows 的 SetCursorPos 要物理像素。
       * devicePixelRatio 是两者的比值，乘一下即可。
       *
       * 只取窗格内部靠下的区域（75% 高度处）：
       *   - 避开右上角的操作按钮（关闭/广播）
       *   - 避开窗格顶部的会话名标签
       *   - 那里一定是终端内容区，点击无副作用
       */
      const reportClickTarget = () => {
        if (this.disposed) return;
        try {
          const app = window.go && window.go.main && window.go.main.App;
          if (!app || typeof app.SetClickTarget !== 'function') return;

          const pane =
            document.querySelector('.pane.focused') ||
            (this.term && this.term.element ? this.term.element.closest('.pane') : null);
          if (!pane) return;

          const r = pane.getBoundingClientRect();
          if (r.width < 20 || r.height < 20) return;

          const dpr = window.devicePixelRatio || 1;
          const cx = Math.round((r.left + r.width / 2) * dpr);
          const cy = Math.round((r.top + r.height * 0.75) * dpr);
          app.SetClickTarget(cx, cy).catch(() => {});
        } catch {
          /* ignore */
        }
      };

      // 立刻报一次，之后每次焦点变化 / 窗格切换再报
      reportClickTarget();
      window.addEventListener('focus', reportClickTarget);
      window.addEventListener('resize', reportClickTarget);
      this._reportClickTarget = reportClickTarget;

    const onWindowFocus = () => {
      if (this.disposed || !this.term) return;
      /*
       * 用 requestAnimationFrame 等一帧：让 WebView2 先完成
       * 它自己的激活流程，否则我们的 focus() 会被它覆盖。
       */
      requestAnimationFrame(() => {
        if (this.disposed || !this.term) return;
        const isActive = typeof this.callbacks.isActive === 'function'
          ? this.callbacks.isActive()
          : true;
        if (!isActive) return;
        this._restoreFocus();
      });
    };

    window.addEventListener('focus', onWindowFocus);

    /*
     * 还要监听 visibilitychange：有些情况下窗口切回来
     * 不会触发 window.focus（比如从最小化恢复），
     * 但一定会触发 visibilitychange。
     */
    const onVisible = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState !== 'visible') return;
      onWindowFocus();
    };
    document.addEventListener('visibilitychange', onVisible);

    /*
     * 兜底：监听 document 上的 keydown。
     *
     * 为什么需要这一层：
     *   Wails/WebView2 在某些情况下（Alt+Tab 切回、从最小化恢复）
     *   不会触发 window.focus 事件 —— 这是 WebView2 的行为差异，
     *   我们控制不了。
     *   但用户敲键盘时 document 一定能收到 keydown。
     *   如果这时焦点不在终端里，就把它抢过来，并且
     *   把这次按键重新送给终端（否则用户的第一下会丢）。
     */
    const onDocKeyDown = (event) => {
      if (this.disposed || !this.term) return;
      const isActive = typeof this.callbacks.isActive === 'function'
        ? this.callbacks.isActive()
        : true;
      if (!isActive) return;

      const el = this.term.element;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (el && active && el.contains(active)) return; // 焦点已在终端，不用管

      /*
       * 焦点不在终端：抢回来。
       * 不 preventDefault —— 让 xterm 自己处理这次按键，
       * 这样用户的第一下不会被吞掉。
       */
      try {
        this.term.focus();
      } catch {
        /* ignore */
      }
    };
    document.addEventListener('keydown', onDocKeyDown, true);

    /*
     * 最外层兜底：轮询 document.hasFocus()。
     *
     * 为什么连 keydown 兜底都不够：
     *   用户 Alt+Tab 切回后，第一下按键可能被 WebView2 自己吃掉
     *   （它要先处理激活），我们的 keydown 监听收不到。
     *   而 document.hasFocus() 反映的是浏览器层面的事实，
     *   轮询它不受按键事件是否被吃掉的影响。
     *
     * 主路径已经交给 Go 侧的 WinEventHook（见 app_focus_hook_windows.go）：
     * 窗口激活时后端直接 SetFocus，这里只是它失效时的兜底。
     * 所以间隔从 500ms 放宽到 2000ms —— 兜底慢 1.5 秒可以接受，
     * 换来的是空闲时每窗格每秒少 1 次 DOM 查询。
     */
    let hadFocus = document.hasFocus();
    this._focusPollTimer = setInterval(() => {
      if (this.disposed) return;
      const now = document.hasFocus();
      if (now && !hadFocus) {
        // 从"无焦点"变成"有焦点"：把焦点交给终端
        const isActive = typeof this.callbacks.isActive === 'function'
          ? this.callbacks.isActive()
          : true;
        if (isActive) this._restoreFocus();
      }
      hadFocus = now;
    }, 2000);

    this._focusCleanup = () => {
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onVisible);
      document.removeEventListener('keydown', onDocKeyDown, true);
      if (this._focusPollTimer) {
        clearInterval(this._focusPollTimer);
        this._focusPollTimer = null;
      }
    };
  }

  write(text) {
    if (!text || this.disposed || !this.term) return;
    /*
     * 直接透传 Uint8Array 给 xterm：它内部自己走 UTF-8 解码，
     * 还能正确处理被切在块边界的多字节字符。
     *
     * 原来统一转字符串再 write，有两个问题：
     *   1. 多一次 TextDecoder.decode + 一次字符串分配
     *   2. {stream: true} 的 decoder 是有状态的，如果某块被 ZMODEM 分支
     *      吞掉，残留状态会污染后续解码
     * xterm 5.5 的 write 签名是 `string | Uint8Array`，见 typings/xterm.d.ts。
     */
    if (text instanceof Uint8Array) {
      try {
        this.term.write(text);
      } catch {
        /* terminal disposed */
      }
      return;
    }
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

  /*
   * 供命令广播调用：把一段输入直接发给这个窗格。
   *
   * 和 onData 里的发送逻辑分开，是因为广播是"别的窗格帮我发"，
   * 不能触发本窗格的 ZMODEM 行跟踪（_trackInputLine）——
   * 那个状态属于用户在本窗格的真实键入，不该被广播内容污染。
   */
  sendInput(data) {
    if (this.disposed || this.zsession) return;
    if (this.ws && this.ws.readyState === 1) {
      this.send({ type: 'input', data });
    }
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
      /*
       * 复制成功时不弹 toast。
       *
       * 为什么：toast 虽然 pointer-events:none 不抢焦点，但它会在
       * 屏幕底部闪一下，打断用户正在看的终端内容。复制是个高频
       * 无声操作（一天几十次），每次弹提示反而烦。
       * 失败才提示 —— 那种情况用户需要知道。
       *
       * 失败提示保留 toast：用户以为复制成功了、去粘贴发现是空的，
       * 那种困惑比闪一下更糟。
       */
      if (!ok) {
        this._notify('复制失败：剪贴板不可用');
        return;
      }
      /*
       * 复制后清掉选中状态。
       * 否则下次按 Ctrl+C 会又复制一遍同样的内容，看起来像"中断没反应"。
       */
      if (this.term) this.term.clearSelection();
      /*
       * 把焦点还给终端。
       *
       * 复制过程中可能发生过：用户点了别处、WebView2 内部
       * 因为 clipboard 权限弹了个看不见的提示。焦点一旦离开
       * xterm，用户接着敲键盘就没反应 —— 表现为"要再点一下"。
       */
      this.focus();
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
      if (!text) {
        // 剪贴板是空的：给个提示，否则用户以为按键没生效
        this._notify('剪贴板为空');
        this.focus();
        return;
      }
      if (this.term && !this.disposed) await this.pasteText(text);
    } catch {
      this._notify('粘贴失败：请允许浏览器访问剪贴板，或使用 Ctrl+Shift+V 授权');
      /*
       * 失败也要把焦点还回来。
       * 读剪贴板失败时 WebView2 可能弹过一个权限提示，
       * 那个提示关掉后焦点不会自动回到 xterm。
       */
      this.focus();
    }
  }

  /*
   * 粘贴一段文本，多行时先确认。
   *
   * 为什么需要确认：
   *   终端把换行当成"回车"，粘贴 10 行文本就等于依次执行 10 条命令。
   *   从文档里复制一段带换行的内容粘进来，很容易误执行破坏性命令
   *   （rm、drop table、reboot 之类）。SecureCRT / iTerm2 都会先弹框。
   *
   * 判定阈值取 2 行：单行文本粘贴是安全且高频的，不该打扰；
   * 一旦出现换行就有连发风险，让用户看一眼。
   *
   * 用户也可以选"逐行发送"：把多行当成一串命令连续发下去，
   * 但仍然先展示一遍，避免完全不看一眼就执行。
   */
  async pasteText(text) {
    const raw = String(text);
    // 统一换行，避免 \r\n 被算成两行
    const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    // 末尾换行会产生一个空串，不算真实行
    const meaningful = normalized.endsWith('\n') ? lines.slice(0, -1) : lines;

    if (meaningful.length <= 1) {
      this.term.paste(raw);
      return;
    }

    /*
     * 多行：弹确认框。预览最多 12 行，避免对话框被超长文本撑爆。
     */
    const previewLines = meaningful.slice(0, 12);
    const more = meaningful.length > previewLines.length;
    const preview = previewLines
      .map((line, i) => `${String(i + 1).padStart(2, ' ')} │ ${line}`)
      .join('\n');

    let ok = false;
    try {
      ok = await this._confirmFn({
        title: '粘贴多行文本',
        message:
          `剪贴板里有 ${meaningful.length} 行内容。\n` +
          '终端会把每一行的换行当成回车，也就是依次执行这些命令。\n\n' +
          preview +
          (more ? `\n   … 还有 ${meaningful.length - previewLines.length} 行` : '') +
          '\n\n确定要粘贴吗？',
        okLabel: '粘贴并执行',
        danger: true,
      });
    } catch {
      ok = false;
    }

    if (!ok) {
      this._notify('已取消粘贴');
      return;
    }
    if (this.disposed || !this.term) return;
    this.term.paste(raw);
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
     * 先问 Go 剪贴板里有没有文件。
     *
     * 必须走 Go：资源管理器 Ctrl+C 复制文件时放的是 CF_HDROP，
     * Chromium 的 navigator.clipboard.read() 读不到这个 Windows
     * 专有格式，所以在浏览器侧判断永远返回"没有文件"，
     * 用户按 Ctrl+V 就会完全没反应。
     */
    const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;
    if (app && typeof app.ReadClipboardFiles === 'function') {
      try {
        /*
         * 不传参数：后端签名是 ReadClipboardFiles()，没有入参。
         * 之前传了 {} 会报 "received 1 arguments to method ... expected 0"。
         */
        const res = await app.ReadClipboardFiles();
        const paths = (res && res.paths) || [];
        if (paths.length) {
          await this.uploadFilesToRemote(paths);
          return;
        }
      } catch {
        /* 读不到就按文字粘贴 */
      }
    }
    // 没有文件就按文字粘贴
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
  /*
   * 从终端最后一行提示符解析远端当前目录。
   *
   * 为什么不在远端执行 pwd：
   *   exec session 是独立的新连接，它的 pwd 永远是 home，
   *   拿不到用户在交互式 shell 里 cd 到的位置。
   *   而终端屏幕上最后一行提示符就写着真实路径。
   *
   * 支持两种常见格式：
   *   y3138@debian13:~/project$
   *   y3138@debian13:/var/log$
   * 前者是 home 相对路径（~），后者是绝对路径。
   *
   * 解析失败返回空串，后端会退到 /tmp。
   */
  parseRemoteCwd() {
    try {
      const lines = this.readBottomLines(20);
      if (!lines || !lines.length) return '';

      // 从下往上找最后一个提示符
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = String(lines[i] || '').trim();
        if (!line) continue;

        /*
         * 匹配 <user>@<host>:<path><prompt>
         * prompt 可能是 $ # % 或 ▸
         * path 允许 ~ 开头，也允许包含 / 和 .
         */
        const m = line.match(/[^\s@]+@[^\s:]+:([~\/][^\s$#%]*)[$#%]/);
        if (!m) continue;

        let dir = m[1].trim();
        if (!dir) continue;

        // ~ 展开成 $HOME（远端 shell 会自己处理 ~）
        // 这里保持原样传回去，后端拼路径时 shell 会展开
        return dir;
      }
      return '';
    } catch {
      return '';
    }
  }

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

    /*
     * 上传到"远端当前目录"，不是写死 /tmp。
     *
     * 用户的直觉是"我 cd 到哪，文件就传到哪"——
     * SecureCRT / Xshell 的 rz 也是这个行为。
     *
     * 当前目录从终端最后一行提示符里解析：
     *   y3138@debian13:~/project$
     *   y3138@debian13:/var/log$
     * 比在远端执行 pwd 靠谱 —— 独立 exec session 的 pwd
     * 永远是 home，拿不到用户交互式 shell 里 cd 到的位置。
     *
     * 解析不出来时传空串，后端会退到 /tmp。
     */
      const cwd = this.parseRemoteCwd();
      try {
        if (app && typeof app.WriteDiag === 'function') {
          // 同时记录屏幕最后几行，看正则为什么没匹配上
          const lines = this.readBottomLines(6);
          app.WriteDiag('UPLOAD', 'cwd=' + JSON.stringify(cwd)).catch(() => {});
        }
      } catch {
        /* ignore */
      }
      let res;
    try {
      res = await app.UploadToPane({ paneId: this.paneId, localPaths: list, remoteDir: cwd });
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
