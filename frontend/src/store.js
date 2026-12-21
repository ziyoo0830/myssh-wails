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
export function applyTheme(theme) {
  if (typeof document === 'undefined') return;
  const resolved = resolveTheme(theme);
  document.documentElement.setAttribute('data-theme', resolved);
  document.documentElement.style.colorScheme = resolved;
}

export function setTheme(theme) {
  const next = THEMES.includes(theme) ? theme : 'system';
  setSettings({ theme: next });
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
  /* 窗格内的 agent 提示条：paneId -> { kind, text, at } */
  agentNotices: {},
  /*
   * 所有窗格里正在跑的 agent，key 是 paneId。
   * 数据来源是终端里的 OSC 7501 上报（hermes 自己发的），不再远程扫描。
   * Ctrl+K 面板直接读这里做汇总。
   */
  liveAgents: {},
  /* 后台监控汇总：需要介入 / 正在干活 的数量，用于标题栏计数 */
  agentSummary: { needs: 0, working: 0 },
  menuOpen: null,
  commandOpen: false,
  panelWidth: loadSettings().panelWidth || 260,
  sftp: { open: false, path: '.', entries: [], selected: null, status: '未连接', loading: false },
  remote: {
    machineId: null,
    watching: false,
    agents: [],
    machine: null,
    hint: '',
    selectedId: null,
    feed: [],
    feedStatus: '',
  },
};

applyTheme();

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
  let attention = 0;
  for (const tab of state.tabs) {
    for (const pane of tab.panes) {
      if (pane.agent && (pane.agent.state === 'blocked' || pane.agent.state === 'done')) attention += 1;
    }
  }
  // 后台监控汇总的「需要你」数量也算进去，取较大值避免重复计数
  const needs = (state.agentSummary && state.agentSummary.needs) || 0;
  if (needs > attention) attention = needs;
  document.title = attention ? `(${attention}) MySSH` : 'MySSH';
}

/**
 * 某个窗格里的 agent 状态变了（来自终端 OSC 7501 上报）。
 *
 * 传 null 表示这个窗格里没有 agent 了（agent 退出 / state=clear）。
 * 这些数据只活在内存里，不落盘 —— 窗格关掉就没了，符合"直接用 CLI 跑"的语义。
 */
export function setLiveAgent(paneId, agent) {
  if (!paneId) return;
  const next = { ...(state.liveAgents || {}) };
  if (!agent) {
    if (!next[paneId]) return;
    delete next[paneId];
  } else {
    next[paneId] = { ...agent, paneId, at: Date.now() };
  }
  state = { ...state, liveAgents: next };
  emit();
  updateTitle();
}

/** 清掉某个窗格的 agent 记录（窗格关闭时调用）。 */
export function clearLiveAgent(paneId) {
  setLiveAgent(paneId, null);
}

/** 所有窗格里正在跑的 agent（Ctrl+K 面板用）。 */
export function getLiveAgents() {
  const map = state.liveAgents || {};
  return Object.values(map).sort((a, b) => (b.at || 0) - (a.at || 0));
}

/** 后台监控把汇总写回来（用于标题栏计数） */
export function setAgentSummary(summary) {
  const next = { needs: 0, working: 0, ...(summary || {}) };
  if (
    state.agentSummary &&
    state.agentSummary.needs === next.needs &&
    state.agentSummary.working === next.working
  ) {
    return;
  }
  state = { ...state, agentSummary: next };
  emit();
  updateTitle();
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
  if (Object.prototype.hasOwnProperty.call(patch, 'theme')) applyTheme(next.theme);
  persistSettings();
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
    // 每个窗格独立的 SFTP 面板状态
    sftp: { open: false, path: '.', entries: [], selected: null, status: '未连接', loading: false },
    paneId: opts.paneId || null,
        name: opts.name || tab.title || (base ? tabName(base) : '新窗格'),
    status: opts.status || 'connecting',
    agent: null,
    agentViewed: false,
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
    tabs: state.tabs.map((t) => ({
      ...t,
      panes: t.panes.map((p) => ({ ...p, agentViewed: t.id === id && p.id === t.activePaneId })),
    })),
  };
  emit();
  const terminal = getTerminal(tab.activePaneId);
  if (terminal && terminal.markViewed) terminal.markViewed();
  updateTitle();
}

export function activatePane(tabId, paneId) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab || !tab.panes.some((p) => p.id === paneId)) return;
  state = {
    ...state,
    activeTabId: tabId,
    tabs: state.tabs.map((t) => {
      if (t.id !== tabId) return { ...t, panes: t.panes.map((p) => ({ ...p, agentViewed: false })) };
      return {
        ...t,
        activePaneId: paneId,
        panes: t.panes.map((p) => ({ ...p, agentViewed: p.id === paneId })),
      };
    }),
  };
  emit();
  const terminal = getTerminal(paneId);
  if (terminal && terminal.markViewed) terminal.markViewed();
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

export function updatePane(paneId, patch) {
  const found = findPane(paneId);
  if (!found) return;
  const { tab, index } = found;
  tab.panes = tab.panes.map((p, i) => (i === index ? { ...p, ...patch } : p));
  state = { ...state, tabs: state.tabs.map((t) => (t.id === tab.id ? tab : t)) };
  emit();
  updateTitle();
}

/** 在某个窗格里弹一条 agent 提示（干完了 / 等你确认 / 出错）。 */
export function showAgentNotice(paneId, notice) {
  if (!paneId) return;
  state = {
    ...state,
    agentNotices: { ...state.agentNotices, [paneId]: { ...notice, at: Date.now() } },
  };
  emit();
}

export function clearAgentNotice(paneId) {
  if (!state.agentNotices[paneId]) return;
  const next = { ...state.agentNotices };
  delete next[paneId];
  state = { ...state, agentNotices: next };
  emit();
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

/** 找出所有跑着某个 agent 的窗格（会话名形如 hermes-agent2）。 */
export function findPanesByAgent(host, agentName) {
  const target = `hermes-${agentName}`;
  const out = [];
  for (const tab of state.tabs) {
    for (const pane of tab.panes) {
      const session = pane.session;
      if (!session) continue;
      if (session.host !== host) continue;
      if (session.name !== target) continue;
      out.push({ tab, pane });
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

export function tabAggregateAgent(tab) {
  const order = { blocked: 0, working: 1, done: 2, idle: 3 };
  let best = null;
  for (const pane of tab.panes) {
    if (!pane.agent) continue;
    if (!best || order[pane.agent.state] < order[best.state]) best = pane.agent;
  }
  return best;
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
  await loadSessions();
  await restorePanes();
}
