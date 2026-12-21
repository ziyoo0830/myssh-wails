import { getState, setState, getTerminal, subscribe, confirm, prompt, toast, showContextMenu } from '../store.js';

export function joinPath(base, name) {
  if (!base || base === '/') return `/${name}`;
  return `${base.replace(/\/+$/, '')}/${name}`;
}

export function dirname(p) {
  if (!p || p === '/') return '/';
  const clean = p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  if (idx <= 0) return '/';
  return clean.slice(0, idx);
}

export function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function activeTab() {
  const s = getState();
  const tab = s.tabs.find((t) => t.id === s.activeTabId);
  if (!tab) return null;
  return tab.panes.find((p) => p.id === tab.activePaneId) || tab.panes[0] || null;
}

/** 每个窗格各自一份 SFTP 状态，互不影响。 */
const DEFAULT_SFTP = { open: false, path: '.', entries: [], selected: null, status: '未连接', loading: false };

function sftpOf(pane) {
  return { ...DEFAULT_SFTP, ...((pane && pane.sftp) || {}) };
}

function patchSftp(patch, target) {
  const pane = target || activeTab();
  if (pane) {
    pane.sftp = { ...sftpOf(pane), ...patch };
    // 让 store 发一次更新通知
    setState({ tabs: [...getState().tabs] });
    return;
  }
  setState({ sftp: { ...sftpOf(null), ...patch } });
}

/**
 * 打开 SFTP 面板。
 * targetPane 是右键点中的那个窗格：不传就作用于当前活动窗格。
 * 必须支持指定窗格 —— 否则在非活动窗格上右键，面板会开到别的窗格里，
 * 看起来就是「点了没反应」。
 */
export function openSftp(targetPane) {
  const pane = targetPane || activeTab();
  if (!pane) {
    toast('请先连接一个会话，再使用 SFTP');
    return;
  }
  patchSftp({ open: true }, pane);
  refreshSftp(undefined, pane);
}

export function closeSftp() {
  patchSftp({ open: false });
}

export function toggleSftp() {
  if (sftpOf(activeTab()).open) closeSftp();
  else openSftp();
}

export async function refreshSftp(targetPath, targetPane) {
  const pane = targetPane || activeTab();
  if (!pane || !sftpOf(pane).open) return;
  if (pane.status !== 'connected') {
    /*
     * 面板已打开但会话还没连上：挂一次监听，连上后自动补刷新。
     * 不这么做的话，用户先开面板、后连接，会一直卡在「等待会话连接…」。
     */
    patchSftp({ status: '等待会话连接…' }, pane);
    if (!refreshSftp._pending) {
      refreshSftp._pending = true;
      const stop = subscribe(() => {
        const p = activeTab();
        if (!p || !sftpOf(p).open) {
          stop();
          refreshSftp._pending = false;
          return;
        }
        if (p.status === 'connected') {
          stop();
          refreshSftp._pending = false;
          refreshSftp(undefined, p);
        }
      });
    }
    return;
  }
  const terminal = getTerminal(pane.id);
  if (!terminal || typeof terminal.sftpRequest !== 'function') {
    patchSftp({ status: 'SFTP 不可用' }, pane);
    return;
  }
  patchSftp({ loading: true, status: '正在读取目录…' }, pane);
  try {
    // 路径按窗格存（pane.sftp.path），不是全局 state.sftp
    const path = targetPath || sftpOf(pane).path || '.';
    const real = await terminal.sftpRequest('realpath', { path });
    const dir = real.path || path;
    const list = await terminal.sftpRequest('list', { path: dir });
    patchSftp(
      {
        path: dir,
        entries: list.entries || [],
        selected: null,
        loading: false,
        status: `${(list.entries || []).length} 项 · ${dir}`,
      },
      pane
    );
  } catch (err) {
    patchSftp({ entries: [], loading: false, status: 'SFTP 不可用：' + err.message }, pane);
  }
}

function base64ToBlob(b64) {
  const raw = atob(b64 || '');
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes]);
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 分块大小：8MB，保证大文件也能传，内存占用恒定 */
const CHUNK = 8 * 1024 * 1024;

export async function downloadEntry(entry) {
  const tab = activeTab();
  if (!tab || !entry || entry.type === "d") return;
  const terminal = getTerminal(tab.id);
  if (!terminal) return;
  const target = joinPath(sftpOf(tab).path, entry.name);
  const total = Number(entry.size) || 0;
  const parts = [];
  try {
    let offset = 0;
    for (;;) {
      const res = await terminal.sftpRequest('read-chunk', { path: target, offset, length: CHUNK });
      const size = (res && res.size) || 0;
      if (!size) break;
      parts.push(base64ToBlob(res.data));
      offset += size;
      if (total && offset >= total) break;
      if (!total && size < CHUNK) break;
    }
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = entry.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    toast(`已下载 ${entry.name}（${formatSize(offset)}）`);
  } catch (err) {
    toast('下载失败：' + err.message);
  }
}

export async function uploadFile(file) {
  const tab = activeTab();
  if (!tab || !file) return;
  const terminal = getTerminal(tab.id);
  if (!terminal) return;
  const target = joinPath(sftpOf(tab).path, file.name);
  const uploadId = `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  patchSftp({ status: `正在上传 ${file.name}…` });
  try {
    await terminal.sftpRequest('write-open', { path: target, uploadId });
    let offset = 0;
    while (offset < file.size) {
      const buf = await file.slice(offset, offset + CHUNK).arrayBuffer();
      await terminal.sftpRequest('write-chunk', { uploadId, data: arrayBufferToBase64(buf) });
      offset += buf.byteLength;
      if (file.size > CHUNK * 2) {
        patchSftp({ status: `正在上传 ${file.name}… ${Math.round((offset / file.size) * 100)}%` });
      }
    }
    await terminal.sftpRequest('write-close', { uploadId });
    patchSftp({ status: `已上传 ${file.name}` });
    toast(`已上传 ${file.name}（${formatSize(file.size)}）`);
    await refreshSftp();
  } catch (err) {
    patchSftp({ status: '上传失败：' + err.message });
    toast('上传失败：' + err.message);
  }
}

export async function mkdirEntry() {
  const tab = activeTab();
  if (!tab) return;
  const name = await prompt({ title: '新建目录', label: '目录名称', value: 'new-folder', okLabel: '创建' });
  if (!name || !name.trim()) return;
  const terminal = getTerminal(tab.id);
  try {
    await terminal.sftpRequest('mkdir', { path: joinPath(getState().sftp.path, name.trim()) });
    await refreshSftp();
    toast('目录已创建');
  } catch (err) {
    toast('创建目录失败：' + err.message);
  }
}

export async function renameEntry(entry) {
  const tab = activeTab();
  if (!tab || !entry) return;
  const name = await prompt({ title: '重命名', label: '新名称', value: entry.name, okLabel: '重命名' });
  if (!name || !name.trim() || name.trim() === entry.name) return;
  const terminal = getTerminal(tab.id);
  try {
    await terminal.sftpRequest('rename', {
      from: joinPath(getState().sftp.path, entry.name),
      to: joinPath(getState().sftp.path, name.trim()),
    });
    await refreshSftp();
    toast('已重命名');
  } catch (err) {
    toast('重命名失败：' + err.message);
  }
}

export async function deleteEntry(entry) {
  const tab = activeTab();
  if (!tab || !entry) return;
  const ok = await confirm({
    title: '删除远程文件',
    message: `确定删除 <b>${entry.name}</b> 吗？此操作不可恢复。`,
    danger: true,
    okLabel: '删除',
  });
  if (!ok) return;
  const terminal = getTerminal(tab.id);
  try {
    await terminal.sftpRequest('remove', { path: joinPath(getState().sftp.path, entry.name) });
    await refreshSftp();
    toast('已删除');
  } catch (err) {
    toast('删除失败：' + err.message);
  }
}

export function entryMenu(entry, x, y) {
  showContextMenu(
    [
      { label: '下载', disabled: entry.type === 'd', action: () => downloadEntry(entry) },
      { label: '重命名…', action: () => renameEntry(entry) },
      { label: '删除', action: () => deleteEntry(entry) },
    ],
    x,
    y
  );
}
