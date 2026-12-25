import { useSyncExternalStore } from 'react';

const SETTINGS_KEY = 'myssh.settings';
const listeners = new Set();
const terminals = new Map();

function loadSettings() {
  const defaults = {
    fontSize: 14,
    scheme: 'traditional',
    // 侧边栏默认收起：整屏留给终端，左边缘窄条上点图标可展开
    showTree: true,
    // 从左边缘图标打开时临时展开，鼠标移走自动收回
    treeAutoHide: false,
    showToolbar: true,
    // 底部状态栏默认隐藏：整屏留给终端，可在「偏好设置」里打开
    showStatus: false,
    // 左侧面板停靠位置：left | right | top | bottom
    dock: 'left',
    notify: false,
    panelWidth: 260,
    // UI settings added by the Apple-style redesign
    menuCollapsed: false,
    theme: 'system',
    // TUI 皮肤：连接时给本次会话注入 PS1（默认关闭，不改服务器文件）
    tuiPrompt: false,
    /*
     * 性能模式：关掉所有动画和毛玻璃，终端像 SecureCRT 一样即时响应。
     * 默认开启 —— 终端工具的第一需求是跟手，不是好看。
     */
    performanceMode: true,
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaults;
    const saved = JSON.parse(raw);
    // 外观可选：跟随系统 / 浅色 / 深色 / TUI；终端配色固定 Traditional
    if (!THEMES.includes(saved.theme)) saved.theme = 'system';
    // 只支持左右停靠，旧的上/下配置归一到左侧
    if (saved.dock !== 'right') saved.dock = 'left';
    saved.scheme = 'traditional';
    /*
     * 一次性迁移：状态栏与侧边栏改成默认隐藏，旧配置也跟随一次；
     * 之后按用户自己的选择保存。
     */
    if (saved.schema !== 6) {
      if (saved.showStatus === undefined || saved.showStatus === true) saved.showStatus = false;
      if (saved.showTree === undefined || saved.showTree === true) saved.showTree = false;
      saved.schema = 6;
      // 顶部菜单栏已经不存在，旧的「菜单栏收起」状态一律清掉
      saved.menuCollapsed = false;
      // 侧边栏不再有展开/收起按钮，始终保持展开
      saved.showTree = true;
      // 状态栏默认不显示
      saved.showStatus = false;
      saved.treeAutoHide = false;
    }
    return { ...defaults, ...saved };
  } catch {
    return defaults;
  }
}

const THEMES = ['light', 'dark', 'system', 'crt', 'tui'];

/*
 * TUI 配色变体。
 *
 * 为什么单独一个设置项而不是新增 data-theme 值：
 *   tui.css 里有 105 处 html[data-theme='tui'] 选择器负责骨架
 *   （方角、等宽字体、去阴影）。如果每个配色都新建一个 theme 值，
 *   这 105 处都要复制一遍，文件会膨胀到 2000 行。
 *
 *   拆成两个属性后：data-theme 永远 'tui'（骨架全命中），
 *   data-tui-scheme 只覆盖配色变量。改一处不影响另一处。
 */
const TUI_SCHEMES = ['green', 'amber', 'cyan', 'gray', 'macos'];
const DARK_QUERY = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function resolveTheme(theme) {
  // 'crt' / 'tui' 是完整皮肤，不跟随系统深浅色。
  if (theme === 'light' || theme === 'dark' || theme === 'crt' || theme === 'tui') return theme;
  return DARK_QUERY && DARK_QUERY.matches ? 'dark' : 'light';
}

/**
 * Write `data-theme` ("light" | "dark") on <html> so theme.css can flip its
 * token block. settings.theme may be "system", which resolves through
 * prefers-color-scheme; <App /> re-applies this whenever the OS scheme
 * changes while theme === 'system'.
 */
export function applyTheme(theme, tuiScheme) {
  if (typeof document === 'undefined') return;
  const resolved = resolveTheme(theme);
  const root = document.documentElement;
  root.setAttribute('data-theme', resolved);
  root.style.colorScheme = resolved;

  /*
   * TUI 配色：只在 tui 主题下有意义。
   *
   * 切到别的主题时把属性去掉，避免残留导致下次切回 tui
   * 时用了意料之外的配色。
   */
  const scheme = TUI_SCHEMES.includes(tuiScheme) ? tuiScheme : 'green';
  if (resolved === 'tui') {
    root.setAttribute('data-tui-scheme', scheme);
  } else {
    root.removeAttribute('data-tui-scheme');
  }
}

/*
 * 应用性能模式。
 *
 * 打开时给 <html> 加 data-performance="fast"，performance.css 里
 * 据此关掉全部 transition / animation / backdrop-filter。
 * 关掉时移除该属性，恢复各主题自带的过渡效果。
 */
export function applyPerformanceMode(enabled) {
  if (typeof document === 'undefined') return;
  if (enabled === false) {
    document.documentElement.removeAttribute('data-performance');
  } else {
    document.documentElement.setAttribute('data-performance', 'fast');
  }
}

export function setTheme(theme) {
  const next = THEMES.includes(theme) ? theme : 'system';
  setSettings({ theme: next });
}

/** 切换 TUI 配色（仅在 tui 主题下可见效果）。 */
export function setTuiScheme(scheme) {
  const next = TUI_SCHEMES.includes(scheme) ? scheme : 'green';
  setSettings({ tuiScheme: next });
}

/**
 * 循环切换 TUI 配色。
 *
 * 快捷键 Alt+T 调用。如果不是 tui 主题，先切到 tui 再换配色 ——
 * 用户按这个键的意图就是想看 TUI 的配色。
 */
export function cycleTuiScheme() {
  const order = TUI_SCHEMES;
  const current = state.settings.tuiScheme || 'green';
  const idx = order.indexOf(current);
  const next = order[(idx + 1) % order.length];
  if (state.settings.theme !== 'tui') {
    setSettings({ theme: 'tui', tuiScheme: next });
  } else {
    setSettings({ tuiScheme: next });
  }
  return next;
}

export function cycleTheme() {
  const order = ['system', 'light', 'dark'];
  const index = order.indexOf(state.settings.theme);
  setTheme(order[(index + 1) % order.length]);
}

export function toggleMenuCollapsed(force) {
  const value = typeof force === 'boolean' ? force : !state.settings.menuCollapsed;
  setSettings({ menuCollapsed: value });
  return value;
}

export function setCommandOpen(open) {
  const next = Boolean(open);
  if (state.commandOpen === next) return;
  state = { ...state, commandOpen: next };
  emit();
}

export function toggleCommand() {
  setCommandOpen(!state.commandOpen);
}

let state = {
  data: { folders: [], sessions: [] },
  tabs: [],
  activeTabId: null,
  selectedId: null,
  selectedKind: null,
  filter: '',
  sidePanel: 'sessions',
  settings: loadSettings(),
  dialogs: [],
  toasts: [],
    contextMenu: null,
    menuOpen: null,
    commandOpen: false,
    panelWidth: loadSettings().panelWidth || 260,
    /*
     * 命令广播：把输入同时发给多个窗格。
     *
     * 存的是 paneId 集合，而不是布尔开关 —— 用户可能只想让其中
     * 三个窗格同步，第四个（比如生产环境）保持独立。
     * 空集合 = 未开启广播。
     */
    broadcastTargets: new Set(),
  };

/*
 * 模块加载时先按 localStorage 里的设置应用一次主题。
 *
 * 必须显式传 theme —— 不传的话 resolveTheme(undefined) 会落到
 * prefers-color-scheme 分支，永远得不到 tui/crt 这类完整皮肤，
 * 表现就是"设置里选了 TUI，首页却还是浅色"。
 * 真正的设置稍后由 loadSettingsFromBackend() 拉回来后再次应用。
 */
applyTheme(state.settings.theme, state.settings.tuiScheme);
applyPerformanceMode(state.settings.performanceMode !== false);

export function getState() {
  return state;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit() {
  for (const fn of listeners) fn();
}

export function setState(patch) {
  state = typeof patch === 'function' ? patch(state) : { ...state, ...patch };
  emit();
}

export function useApp() {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/* ------------------------------------------------------------------ */
/* terminals                                                           */
/* ------------------------------------------------------------------ */

export function registerTerminal(id, session) {
  terminals.set(id, session);
}

export function unregisterTerminal(id) {
  terminals.delete(id);
}

export function getTerminal(id) {
  if (id) return terminals.get(id) || null;
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  return tab ? terminals.get(tab.activePaneId) || null : null;
}

/* ------------------------------------------------------------------ */
/* 命令广播                                                            */
/* ------------------------------------------------------------------ */

/*
 * 命令广播：把一次输入同步发到多个窗格。
 *
 * 典型用法：同时给 3 台服务器装同一个包、改同一个配置。
 * MobaXterm 叫 Multi-execution，Warp 叫 synchronized inputs。
 *
 * 为什么用 Set 而不是单个开关：
 *   用户往往只想同步"这几台"，比如测试环境全部同步、
 *   生产环境单独操作。一个全局开关太粗，容易误发。
 */

/** 把窗格加入广播目标（已在其中则忽略）。 */
export function addBroadcastTarget(paneId) {
  if (!paneId || state.broadcastTargets.has(paneId)) return;
  const next = new Set(state.broadcastTargets);
  next.add(paneId);
  state = { ...state, broadcastTargets: next };
  emit();
}

/** 把窗格移出广播目标。 */
export function removeBroadcastTarget(paneId) {
  if (!state.broadcastTargets.has(paneId)) return;
  const next = new Set(state.broadcastTargets);
  next.delete(paneId);
  state = { ...state, broadcastTargets: next };
  emit();
}

/** 切换某个窗格的广播状态，返回切换后的值。 */
export function toggleBroadcastTarget(paneId) {
  const on = !state.broadcastTargets.has(paneId);
  if (on) addBroadcastTarget(paneId);
  else removeBroadcastTarget(paneId);
  return on;
}

/** 清空所有广播目标。 */
export function clearBroadcast() {
  if (!state.broadcastTargets.size) return;
  state = { ...state, broadcastTargets: new Set() };
  emit();
}

/**
 * 把当前 tab 里所有已连接的窗格设为广播目标。
 *
 * 快捷操作：分屏之后一键让所有窗格同步，
 * 比逐个点勾选快得多。
 */
export function broadcastAllPanesInTab() {
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  if (!tab) return 0;
  const next = new Set(state.broadcastTargets);
  let added = 0;
  for (const p of tab.panes) {
    // 只同步真正连上的窗格，避免把输入灌进还没连的窗格
    if (p.status === 'connected' && !next.has(p.id)) {
      next.add(p.id);
      added += 1;
    }
  }
  if (added) {
    state = { ...state, broadcastTargets: next };
    emit();
  }
  return added;
}

/** 当前是否处于广播状态。 */
export function isBroadcasting() {
  return state.broadcastTargets.size > 0;
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

let toastSeq = 0;

export function toast(message) {
  const id = ++toastSeq;
  state = { ...state, toasts: [...state.toasts, { id, message }] };
  emit();
  setTimeout(() => {
    state = { ...state, toasts: state.toasts.filter((t) => t.id !== id) };
    emit();
  }, 3400);
}

function updateTitle() {
  /*
   * 标题栏只显示固定名字。
   *
   * 之前会根据窗格里的 agent 状态加 "(N)" 前缀提醒有任务需要处理，
   * agent 监控移除后就没有这个计数来源了，保留固定标题即可。
   */
  document.title = 'MySSH';
}

export function persistSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch {
    /* ignore */
  }
}

export function setSettings(patch) {
  const next = { ...state.settings, ...patch };
  state = { ...state, settings: next };
  if (
    Object.prototype.hasOwnProperty.call(patch, 'theme') ||
    Object.prototype.hasOwnProperty.call(patch, 'tuiScheme')
  ) {
    applyTheme(next.theme, next.tuiScheme);
  }
  persistSettings();
  /*
   * 同时写后端 settings.json。
   *
   * localStorage 跟着 WebView2 的用户数据目录走，换 exe 位置或清缓存就没了；
   * 后端文件在 %APPDATA%\MySSH\data 下，跨版本稳定。
   * 主题和配色是用户明确改过的偏好，丢了会显得"设置没保存"。
   *
   * 只传改动的字段（patch 本来就是增量的），后端 ApplySettingsPatch 负责合并。
   * 失败不阻塞：localStorage 已经写了，下次启动还能读回来。
   */
  try {
    fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).catch(() => {});
  } catch {
    /* 后端未就绪（纯浏览器调试）：只用 localStorage */
  }
  emit();
}

/**
 * 每个功能页的默认宽度：按内容多少来定。
 * 工具/菜单只有短标签，不需要和会话树一样宽。
 */
const PANEL_DEFAULT_WIDTH = {
  sessions: 260,
  menu: 210,
  tools: 150,
  panes: 320,
  agents: 300,
};

/** 用户手动拖过的宽度，按面板分别记住。 */
const panelWidths = {};

export function setPanelWidth(width) {
  const next = Math.min(460, Math.max(150, Math.round(width)));
  panelWidths[state.sidePanel] = next;
  state = { ...state, panelWidth: next };
  persistSettings();
  emit();
}

/* ------------------------------------------------------------------ */
/* dialogs                                                             */
/* ------------------------------------------------------------------ */

let dialogSeq = 0;

export function openDialog(type, props = {}) {
  const id = ++dialogSeq;
  state = { ...state, dialogs: [...state.dialogs, { id, type, props }] };
  emit();
  return id;
}

export function closeDialog(id, result) {
  const dialog = state.dialogs.find((d) => d.id === id);
  state = { ...state, dialogs: state.dialogs.filter((d) => d.id !== id) };
  emit();
  if (dialog && typeof dialog.resolve === 'function') dialog.resolve(result);
}

export function confirm(options) {
  return new Promise((resolve) => {
    const id = openDialog('confirm', options);
    const current = state.dialogs.find((d) => d.id === id);
    current.resolve = resolve;
  });
}

export function prompt(options) {
  return new Promise((resolve) => {
    const id = openDialog('prompt', options);
    const current = state.dialogs.find((d) => d.id === id);
    current.resolve = resolve;
  });
}

/* ------------------------------------------------------------------ */
/* context menu / menus                                                */
/* ------------------------------------------------------------------ */

export function showContextMenu(items, x, y) {
  state = { ...state, contextMenu: { items, x, y } };
  emit();
}

export function hideContextMenu() {
  if (!state.contextMenu) return;
  state = { ...state, contextMenu: null };
  emit();
}

export function setMenuOpen(menu) {
  state = { ...state, menuOpen: menu };
  emit();
}

/* ------------------------------------------------------------------ */
/* selection / side panel                                              */
/* ------------------------------------------------------------------ */

export function selectNode(id, kind) {
  state = { ...state, selectedId: id, selectedKind: kind };
  emit();
}

export function setFilter(filter) {
  state = { ...state, filter };
  emit();
}

export function setSidePanel(panel) {
  const width = panelWidths[panel] || PANEL_DEFAULT_WIDTH[panel] || state.panelWidth;
  state = { ...state, sidePanel: panel, panelWidth: width };
  emit();
}

/* ------------------------------------------------------------------ */
/* sessions                                                            */
/* ------------------------------------------------------------------ */

/*
 * 从后端拉取设置，覆盖 localStorage 里的值。
 *
 * 为什么需要：设置原本只存在 localStorage（Electron 版的做法），
 * 但 Wails 版把设置落盘到 %APPDATA%\MySSH\data\settings.json。
 * 如果只读 localStorage，用户在别处（或手动）改的设置永远不生效，
 * 表现为"主题改了但界面没变"。
 *
 * 后端是权威来源：拉到就用，拉不到就沿用 localStorage 的旧值。
 */
async function loadSettingsFromBackend() {
  /*
   * Wails 的 window.go 是异步注入的：页面刚加载时可能还不存在。
   * 之前只试一次，失败就静默跳过，导致主题永远停在默认值。
   * 这里最多重试 20 次（每次 150ms，总共约 3 秒）。
   */
  let res = null;
  for (let i = 0; i < 20; i++) {
    if (typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App) {
      try {
        const r = await fetch('/api/settings');
        if (r.ok) {
          res = r;
          break;
        }
      } catch {
        /* 后端还没起来，下一轮再试 */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!res) {
    /*
     * 一直拿不到后端设置：至少把 localStorage 里的主题应用上，
     * 否则用户选了 TUI 却看到浅色界面。
     */
    applyTheme(state.settings.theme, state.settings.tuiScheme);
    applyPerformanceMode(state.settings.performanceMode !== false);
    return;
  }
  try {
    const remote = await res.json();
    if (!remote || typeof remote !== 'object') return;
    /*
     * 只覆盖前端认识的字段，避免后端多出来的字段污染 state。
     * scheme 例外：前端固定用 session.colorScheme 决定终端配色，
     * 所以这里同样保留 traditional（和 loadSettings 的处理一致）。
     */
      const merged = { ...state.settings, ...remote };
      if (!THEMES.includes(merged.theme)) merged.theme = state.settings.theme;
      merged.scheme = 'traditional';
      state = { ...state, settings: merged };
      /*
       * 立刻应用主题。
       *
       * 模块加载时 applyTheme() 用的是默认 'system'，
       * 从后端读到真实设置（比如 tui）后必须重新应用一次，
       * 否则欢迎页会一直停在默认外观上。
       */
      applyTheme(merged.theme, merged.tuiScheme);
      applyPerformanceMode(merged.performanceMode !== false);
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
      emit();
  } catch {
    /* 后端不可用：沿用 localStorage，不打扰用户 */
  }
}

export async function loadSessions() {
  try {
    const res = await fetch('/api/sessions');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state = {
      ...state,
      data: {
        folders: Array.isArray(data.folders) ? data.folders : [],
        sessions: Array.isArray(data.sessions) ? data.sessions : [],
      },
    };
    emit();
  } catch (err) {
    toast('加载会话失败：' + err.message);
  }
}

export async function persistSessions() {
  try {
    const res = await fetch('/api/sessions', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.data),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state = { ...state, data: { folders: data.folders || [], sessions: data.sessions || [] } };
    emit();
  } catch (err) {
    toast('保存会话失败：' + err.message);
  }
}

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function defaultSession(extra = {}) {
  return {
    name: '',
    host: '',
    port: 22,
    username: '',
    auth: { method: 'password', password: '', keyPath: '', passphrase: '' },
    term: 'xterm-256color',
    fontSize: state.settings.fontSize,
    fontFamily: 'Consolas',
    colorScheme: state.settings.scheme,
    scrollback: 5000,
    logging: { enabled: false },
    folderId: null,
    ...extra,
  };
}

export async function saveSession(cfg, existingId) {
  if (existingId) {
    const idx = state.data.sessions.findIndex((s) => s.id === existingId);
    if (idx >= 0) {
      const next = { ...cfg, id: existingId };
      state.data.sessions[idx] = next;
      await persistSessions();
      return next;
    }
  }
  const session = { ...defaultSession(), ...cfg, id: newId('sess') };
  state.data.sessions.push(session);
  await persistSessions();
  return session;
}

/*
 * 把窗格的终端配色存回它所属的会话配置。
 *
 * 调用时机：窗格关闭时（closePane / dispose）。
 *
 * 为什么"最后关闭的赢"：
 *   同一会话开两个窗格，用户可能给它们设了不同颜色。
 *   关掉窗格 A（琥珀）时存 amber，关掉窗格 B（青色）时存 cyan，
 *   最终会话记住的是 cyan —— 也就是最后关闭那个。
 *   这符合"最后操作生效"的直觉，也避免要维护多份颜色记录。
 *
 * 没有 session.id（比如空窗格、临时连接）时直接返回：
 * 那种窗格没有可持久化的配置。
 */
export async function savePaneSchemeToSession(paneId, scheme) {
  if (!paneId || !scheme) return;

  // 从当前 tabs 里找这个窗格，拿它挂的会话
  let sessionId = null;
  for (const tab of state.tabs) {
    for (const pane of tab.panes) {
      if (pane.id === paneId) {
        sessionId = pane.session && pane.session.id;
        break;
      }
    }
    if (sessionId) break;
  }
  if (!sessionId) return;

  const idx = state.data.sessions.findIndex((s) => s.id === sessionId);
  if (idx < 0) return;

  // 已经是同一个值就不用写盘
  if (state.data.sessions[idx].tuiScheme === scheme) return;

  state.data.sessions[idx] = { ...state.data.sessions[idx], tuiScheme: scheme };
  try {
    await persistSessions();
  } catch {
    /* 写盘失败不影响关窗格，静默即可 */
  }
}

export async function deleteSession(id) {
  state.data.sessions = state.data.sessions.filter((s) => s.id !== id);
  if (state.selectedId === id) {
    state.selectedId = null;
    state.selectedKind = null;
  }
  await persistSessions();
}

export async function duplicateSession(session) {
  const copy = {
    ...JSON.parse(JSON.stringify(session)),
    id: newId('sess'),
    name: `${session.name} (副本)`,
  };
  state.data.sessions.push(copy);
  await persistSessions();
  selectNode(copy.id, 'session');
  toast(`已复制会话：${copy.name}`);
  return copy;
}

export async function createFolder(name, parentId = null) {
  const folder = { id: newId('folder'), name, parentId: parentId || null, expanded: true };
  state.data.folders.push(folder);
  await persistSessions();
  selectNode(folder.id, 'folder');
  return folder;
}

export async function renameFolder(id, name) {
  const folder = state.data.folders.find((f) => f.id === id);
  if (!folder) return;
  folder.name = name;
  await persistSessions();
}

export async function deleteFolder(id) {
  const remove = new Set([id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const f of state.data.folders) {
      if (f.parentId && remove.has(f.parentId) && !remove.has(f.id)) {
        remove.add(f.id);
        changed = true;
      }
    }
  }
  state.data.folders = state.data.folders.filter((f) => !remove.has(f.id));
  state.data.sessions.forEach((s) => {
    if (remove.has(s.folderId)) s.folderId = null;
  });
  if (remove.has(state.selectedId)) {
    state.selectedId = null;
    state.selectedKind = null;
  }
  await persistSessions();
}

export async function toggleFolder(id) {
  const folder = state.data.folders.find((f) => f.id === id);
  if (!folder) return;
  folder.expanded = !folder.expanded;
  emit();
  await persistSessions();
}

export function findSession(id) {
  return state.data.sessions.find((s) => s.id === id) || null;
}

/* ------------------------------------------------------------------ */
/* tabs & split panes                                                  */
/* ------------------------------------------------------------------ */

const MAX_PANES_PER_TAB = 8;
const MAX_TOTAL_PANES = 24;

function tabName(session) {
  if (!session) return '新窗格';
  return session.name || `${session.username}@${session.host}`;
}

function makePane(tab, session, opts = {}) {
  const base = session || null;
  return {
    id: opts.id || 'pane_' + Math.random().toString(36).slice(2, 8),
    tabId: tab.id,
    session: base
      ? { ...base, scrollback: Math.min(Number(base.scrollback) || 3000, 3000) }
      : null,
    // 空窗格：先显示欢迎页让用户挑会话
    pending: Boolean(opts.pending),
    paneId: opts.paneId || null,
      name: opts.name || tab.title || (base ? tabName(base) : '新窗格'),
      status: opts.status || 'connecting',
      logPath: null,
    size: { cols: 100, rows: 30 },
    connectedAt: 0,
    info: null,
    zmodem: null,
  };
}

function makeLeaf(paneId) {
  return { type: 'leaf', paneId };
}

function makeSplit(direction, children, sizes) {
  return {
    type: 'split',
    id: 'split_' + Math.random().toString(36).slice(2, 8),
    direction,
    children,
    sizes: sizes || children.map(() => 100 / children.length),
  };
}

/** 按「从左到右、从上到下」的顺序列出窗格 id（Alt+数字 切换用）。 */
export function paneOrder(tab) {
  if (!tab || !tab.layout) return tab && tab.panes ? tab.panes.map((p) => p.id) : [];
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (node.type === 'leaf') { out.push(node.paneId); return; }
    (node.children || []).forEach(walk);
  };
  walk(tab.layout);
  return out;
}

function replaceLeaf(node, paneId, replacement) {
  if (!node) return replacement;
  if (node.type === 'leaf') return node.paneId === paneId ? replacement : node;
  return { ...node, children: node.children.map((child) => replaceLeaf(child, paneId, replacement)) };
}

function removeLeaf(node, paneId) {
  if (!node) return null;
  if (node.type === 'leaf') return node.paneId === paneId ? null : node;
  /*
   * 逐个处理，记住哪个被删了。
   * 不能直接 filter 后重算 sizes —— 那样用户拖出来的比例会被抹平成均分，
   * 关掉一个窗格时旁边的窗格会突然变大变小（看起来像"跳"）。
   */
  const kept = [];
  const keptSizes = [];
  node.children.forEach((child, i) => {
    const next = removeLeaf(child, paneId);
    if (next) {
      kept.push(next);
      keptSizes.push(Number(node.sizes?.[i]) || 0);
    }
  });
  if (!kept.length) return null;
  if (kept.length === 1) return kept[0];
  /*
   * 保留剩余窗格之间的相对比例，再归一化到 100。
   * 例：[70, 15, 15] 删掉第 3 个 → 剩 70 和 15，归一化后 [82.35, 17.65]，
   * 而不是被抹平成 [50, 50]。
   */
  const total = keptSizes.reduce((sum, n) => sum + n, 0);
  const sizes =
    total > 0
      ? keptSizes.map((n) => (n / total) * 100)
      : kept.map(() => 100 / kept.length);
  return { ...node, children: kept, sizes };
}

function findPane(paneId) {
  for (const tab of state.tabs) {
    const index = tab.panes.findIndex((p) => p.id === paneId);
    if (index >= 0) return { tab, pane: tab.panes[index], index };
  }
  return null;
}

export function findTab(tabId) {
  return state.tabs.find((t) => t.id === tabId) || null;
}

export function activePane() {
  const tab = state.tabs.find((t) => t.id === state.activeTabId);
  if (!tab) return null;
  return tab.panes.find((p) => p.id === tab.activePaneId) || tab.panes[0] || null;
}

export function openSession(session, opts = {}) {
  const id = 'tab_' + Math.random().toString(36).slice(2, 8);
  const tab = {
    id,
    title: opts.title || tabName(session),
    panes: [],
    layout: null,
    activePaneId: null,
  };
  const pane = makePane(tab, session, { paneId: opts.paneId });
  tab.panes.push(pane);
  tab.layout = makeLeaf(pane.id);
  tab.activePaneId = pane.id;
  state = { ...state, tabs: [...state.tabs, tab], activeTabId: id };
  emit();
  return tab;
}

export function activateTab(id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  state = {
    ...state,
    activeTabId: id,
    tabs: state.tabs.map((t) => ({ ...t })),
  };
  emit();
  const terminal = getTerminal(tab.activePaneId);
  updateTitle();
}

export function activatePane(tabId, paneId) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab || !tab.panes.some((p) => p.id === paneId)) return;
  state = {
    ...state,
    activeTabId: tabId,
    tabs: state.tabs.map((t) => {
      if (t.id !== tabId) return t;
      return {
        ...t,
        activePaneId: paneId,
      };
    }),
  };
  emit();
  const terminal = getTerminal(paneId);
  updateTitle();
}

export function splitPane(paneId, direction, options = {}) {
  const found = findPane(paneId);
  if (!found) return null;
  const { tab, pane } = found;
  if (tab.panes.length >= MAX_PANES_PER_TAB) {
    toast(`每个标签页最多 ${MAX_PANES_PER_TAB} 个窗格`);
    return null;
  }
  const total = state.tabs.reduce((n, t) => n + t.panes.length, 0);
  if (total >= MAX_TOTAL_PANES) {
    toast(`窗格总数最多 ${MAX_TOTAL_PANES} 个，请先关闭一些窗格`);
    return null;
  }
      const index = tab.panes.length + 1;
      const next = makePane(tab, options.empty ? null : pane.session, {
        name: `${tab.title} · ${index}`,
        pending: Boolean(options.empty),
      });
      tab.panes.push(next);
      // before = 新窗格在左/上；否则在右/下
      const leaves = options.before ? [makeLeaf(next.id), makeLeaf(paneId)] : [makeLeaf(paneId), makeLeaf(next.id)];
      tab.layout = replaceLeaf(tab.layout, paneId, makeSplit(direction, leaves, [50, 50]));
  tab.activePaneId = next.id;
  state = { ...state, activeTabId: tab.id, tabs: state.tabs.map((t) => (t.id === tab.id ? tab : t)) };
      emit();
      return next;
    }

    /** 空窗格里选好会话后，把会话绑到这个窗格上并开始连接。 */
    export function bindPaneSession(paneId, session) {
      const found = findPane(paneId);
      if (!found || !session) return;
      const { tab, pane } = found;
      pane.session = { ...session, scrollback: Math.min(Number(session.scrollback) || 3000, 3000) };
      pane.pending = false;
      pane.status = 'connecting';
      pane.name = session.name || pane.name;
      tab.activePaneId = pane.id;
      state = { ...state, activeTabId: tab.id, tabs: state.tabs.map((t) => (t.id === tab.id ? tab : t)) };
      emit();
    }

export function setSplitSizes(tabId, splitId, sizes) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const update = (node) => {
    if (!node) return node;
    if (node.type === 'leaf') return node;
    if (node.id === splitId) return { ...node, sizes };
    return { ...node, children: node.children.map(update) };
  };
  tab.layout = update(tab.layout);
  state = { ...state, tabs: state.tabs.map((t) => (t.id === tabId ? tab : t)) };
  emit();
}

export function closePane(paneId) {
  const found = findPane(paneId);
  if (!found) return;
  const { tab, pane, index } = found;
  const terminal = getTerminal(pane.id);
  if (terminal && terminal.dispose) terminal.dispose();
  unregisterTerminal(pane.id);
  tab.panes = tab.panes.filter((p) => p.id !== paneId);
  tab.layout = removeLeaf(tab.layout, paneId);
  if (!tab.panes.length) {
    // 窗格全关了就关标签页；如果这是最后一个标签页，closeTab 会退出程序
    closeTab(tab.id);
    return;
  }
  if (tab.activePaneId === paneId) {
    tab.activePaneId = tab.panes[Math.min(index, tab.panes.length - 1)].id;
  }
  state = { ...state, tabs: state.tabs.map((t) => (t.id === tab.id ? tab : t)) };
  emit();
  updateTitle();
  /*
   * 关闭窗格后剩余窗格会吃掉空出来的空间，但 xterm 不知道尺寸变了。
   * ResizeObserver 在 flex 重排时不一定可靠，这里显式通知一次 ——
   * 否则旧尺寸下继续输出就会刷屏/错行。
   *
   * 放到下一帧：等 React 把新的 flex 尺寸渲染到 DOM 上再 fit。
   */
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('resize'));
    });
  }
}

export function closeActivePane() {
  const pane = activePane();
  const tab = pane ? findTab(pane.tabId) : null;
  if (!tab) return;
  // 关掉最后一个窗格 → 关标签页 → 若已无标签页则退出程序
  closePane(pane.id);
}

export function closeTab(id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  const isLast = state.tabs.length === 1;
  for (const pane of tab.panes) {
    const terminal = getTerminal(pane.id);
    if (terminal && terminal.dispose) terminal.dispose();
    unregisterTerminal(pane.id);
  }
  const idx = state.tabs.findIndex((t) => t.id === id);
  const tabs = state.tabs.filter((t) => t.id !== id);
  let activeTabId = state.activeTabId;
  if (activeTabId === id) activeTabId = tabs.length ? tabs[Math.min(idx, tabs.length - 1)].id : null;
  state = { ...state, tabs, activeTabId };
  emit();
  updateTitle();
  /*
   * 关掉最后一个标签页 = 没有会话了，直接把程序关掉。
   * 不留一个「只剩欢迎页」的空壳：那个界面上的 X 点不动，用户会以为卡死。
   */
  if (isLast) quitApp();
}

/** 退出程序：桌面版关窗口；浏览器版尽量关掉标签页。 */
export function quitApp() {
  const api = typeof window !== 'undefined' ? window.__mysshWindow : null;
  if (api && api.active) {
    try {
      const result = api.close();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* 窗口已经没了 */
    }
    return;
  }
  try {
    window.close();
  } catch {
    /* ignore */
  }
}

export function closeOtherTabs() {
  const keep = state.activeTabId;
  for (const tab of [...state.tabs]) {
    // 「关闭其它标签页」不能把最后一个也关掉，否则会触发退出程序
    if (tab.id !== keep && state.tabs.length > 1) closeTab(tab.id);
  }
}

export function closeAllTabs() {
  for (const tab of [...state.tabs]) closeTab(tab.id);
}

/*
 * 设置某个窗格的终端配色（任何皮肤下都生效：走 TUI 调色板）。
 *
 * 存在 session 上而不是 pane 上：配色是终端实例的属性，
 * xterm 的 theme 选项要直接改那个实例。
 *
 * 立刻调用 applyScheme() 重绘 —— 不这样的话用户点了菜单
 * 要等下次重连才看到变化，看起来像没生效。
 */
/*
 * 设置终端配色。
 *
 * 参数是 TerminalSession 实例而不是 paneId：
 *   实测 terminals.get(paneId) 会查不到（key 和 session.paneId 不一致），
 *   调用方手上本来就有终端对象，直接传进来最可靠。
 *
 * 返回值：实际生效的配色 id，调用方用来显示提示。
 */
export function applyPaneScheme(term, scheme) {
  if (!term || !term.session) return null;
  term.session.tuiScheme = scheme;
  if (typeof term.applyScheme === 'function') term.applyScheme();
  emit();

  /*
   * 顺手写回会话配置。
   *
   * 为什么不等到窗格关闭再存：
   *   关闭路径有好几条（点 ×、Ctrl+W、程序退出），
   *   每条都要记得调用保存函数，漏一条就丢配置。
   *   在"用户改配色"这一瞬间直接落盘最可靠 ——
   *   这个动作本来就是低频的，不担心写盘压力。
   *
   * 同一会话的多个窗格：后设置的覆盖前面的，
   * 等价于"最后关闭的那个赢"。
   */
  const sid = term.session.id;
  if (sid) {
    const idx = state.data.sessions.findIndex((x) => x.id === sid);
    if (idx >= 0 && state.data.sessions[idx].tuiScheme !== scheme) {
      state.data.sessions[idx] = { ...state.data.sessions[idx], tuiScheme: scheme };
      persistSessions().catch(() => {});
    }
  }
  return scheme;
}

/** 读取某个终端当前的配色（窗格自己的 > 全局的 > green）。 */
export function termScheme(term) {
  const own = term && term.session ? term.session.tuiScheme : null;
  return own || state.settings.tuiScheme || 'green';
}

/*
 * 循环切换某个终端的配色（任何皮肤下都生效：走 TUI 调色板）。
 *
 * 从当前值 +1 开始而不是从头：用户连按几次是想看不同效果，
 * 每次从 green 开始的话第二次按就和第一次一样，像没生效。
 */
export function cyclePaneScheme(term) {
  const order = TUI_SCHEMES;
  const current = termScheme(term);
  const idx = order.indexOf(current);
  const next = order[(idx + 1) % order.length];
  return applyPaneScheme(term, next);
}

export function updatePane(paneId, patch) {
  const found = findPane(paneId);
  if (!found) return;
  const { tab, index } = found;
  tab.panes = tab.panes.map((p, i) => (i === index ? { ...p, ...patch } : p));
  state = { ...state, tabs: state.tabs.map((t) => (t.id === tab.id ? tab : t)) };
  emit();
  updateTitle();
}

/** 找出所有跑着某个 tmux 会话的窗格。 */
export function findPanesBySession(host, sessionName) {
  const out = [];
  for (const tab of state.tabs) {
    for (const pane of tab.panes) {
      const session = pane.session;
      if (session && session.host === host && session.name === sessionName) out.push({ tab, pane });
    }
  }
  return out;
}

export function updateTab(id, patch) {
  state = {
    ...state,
    tabs: state.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)),
  };
  emit();
  updateTitle();
}

export async function restorePanes() {
  try {
    const res = await fetch('/api/panes');
    if (!res.ok) return;
    const data = await res.json();
    const panes = (data.panes || []).filter((p) => p.status === 'connected' || p.status === 'connecting');
    for (const pane of panes) {
      openSession(
        {
          id: pane.paneId,
          name: pane.title,
          host: pane.host,
          port: pane.port,
          username: pane.username,
          fontSize: state.settings.fontSize,
          colorScheme: state.settings.scheme,
        },
        { paneId: pane.paneId }
      );
    }
    if (panes.length) toast(`已恢复 ${panes.length} 个仍在运行的窗格`);
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* init                                                                */
/* ------------------------------------------------------------------ */

let initialized = false;

export async function init() {
  if (initialized) return;
  initialized = true;
  await loadSettingsFromBackend();
  await loadSessions();
  await restorePanes();
}
