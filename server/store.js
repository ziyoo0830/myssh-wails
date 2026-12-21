import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(__dirname, '..');
// Desktop shells (Electron) point this at a writable, install-independent folder
// such as %APPDATA%\MySSH\data so sessions survive rebuilds and read-only installs.
export const DATA_DIR = process.env.MYSSH_DATA_DIR
  ? path.resolve(process.env.MYSSH_DATA_DIR)
  : path.join(ROOT_DIR, 'data');
export const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
export const KNOWN_HOSTS_FILE = path.join(DATA_DIR, 'known_hosts.json');
export const LOG_DIR = path.join(DATA_DIR, 'logs');

export function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function defaultSessions() {
  let user = 'root';
  try {
    user = process.env.USERNAME || os.userInfo().username || 'root';
  } catch {
    /* ignore */
  }
  return {
    version: 1,
    folders: [
      { id: 'folder_default', name: '默认会话', parentId: null, expanded: true },
      { id: 'folder_demo', name: '演示', parentId: null, expanded: true },
    ],
    sessions: [
      {
        id: 'sess_demo',
        name: 'Demo Shell (localhost:2222)',
        folderId: 'folder_demo',
        host: '127.0.0.1',
        port: 2222,
        username: 'demo',
        auth: { method: 'password', password: 'demo' },
        term: 'xterm-256color',
        fontSize: 14,
        fontFamily: 'Consolas',
        colorScheme: 'classic',
        scrollback: 5000,
        logging: { enabled: false },
      },
      {
        id: 'sess_local',
        name: `本机 SSH (${user}@localhost)`,
        folderId: 'folder_default',
        host: '127.0.0.1',
        port: 22,
        username: user,
        auth: { method: 'password' },
        term: 'xterm-256color',
        fontSize: 14,
        fontFamily: 'Consolas',
        colorScheme: 'traditional',
        scrollback: 5000,
        logging: { enabled: false },
      },
    ],
  };
}

function writeJsonAtomic(file, value) {
  ensureDataDirs();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeSessions(data) {
  if (!data || typeof data !== 'object') return defaultSessions();
  const folders = Array.isArray(data.folders)
    ? data.folders
        .filter((f) => f && typeof f.id === 'string')
        .map((f) => ({
          id: f.id,
          name: String(f.name || '未命名文件夹'),
          parentId: f.parentId ? String(f.parentId) : null,
          expanded: f.expanded !== false,
        }))
    : [];
  const sessions = Array.isArray(data.sessions)
    ? data.sessions
        .filter((s) => s && typeof s.id === 'string')
        .map((s) => ({
          id: s.id,
          name: String(s.name || s.host || '未命名会话'),
          folderId: s.folderId ? String(s.folderId) : null,
          host: String(s.host || ''),
          port: Number(s.port) || 22,
          username: String(s.username || ''),
          auth: {
            method: ['password', 'publickey', 'keyboard-interactive', 'agent', 'auto'].includes(s.auth?.method)
              ? s.auth.method
              : 'password',
            password: typeof s.auth?.password === 'string' ? s.auth.password : '',
            keyPath: typeof s.auth?.keyPath === 'string' ? s.auth.keyPath : '',
            privateKey: typeof s.auth?.privateKey === 'string' ? s.auth.privateKey : '',
            passphrase: typeof s.auth?.passphrase === 'string' ? s.auth.passphrase : '',
          },
          term: String(s.term || 'xterm-256color'),
          fontSize: Number(s.fontSize) || 14,
          fontFamily: String(s.fontFamily || 'Consolas'),
          colorScheme: String(s.colorScheme || 'traditional'),
          scrollback: Number(s.scrollback) || 5000,
          logging: { enabled: !!s.logging?.enabled },
          acceptNewHostKey: !!s.acceptNewHostKey,
          // 保活会话的启动命令（例如 tmux attach hermes-x）
          ...(s.startCommand ? { startCommand: String(s.startCommand) } : {}),
        }))
    : [];
  return { version: 1, folders, sessions };
}

export function loadSessions() {
  try {
    const raw = fs.readFileSync(SESSIONS_FILE, 'utf8');
    const data = normalizeSessions(JSON.parse(raw));
    if (data && (data.folders.length || data.sessions.length)) return data;
    return defaultSessions();
  } catch {
    const data = defaultSessions();
    try {
      writeJsonAtomic(SESSIONS_FILE, data);
    } catch {
      /* ignore */
    }
    return data;
  }
}

export function saveSessions(data) {
  const normalized = normalizeSessions(data);
  if (!normalized) throw new Error('会话数据格式无效');
  writeJsonAtomic(SESSIONS_FILE, normalized);
  return normalized;
}

export function loadKnownHosts() {
  try {
    const raw = fs.readFileSync(KNOWN_HOSTS_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data.hosts === 'object') return data;
  } catch {
    /* ignore */
  }
  return { version: 1, hosts: {} };
}

export function saveKnownHosts(data) {
  writeJsonAtomic(KNOWN_HOSTS_FILE, data);
  return data;
}

export function deleteKnownHost(id) {
  const data = loadKnownHosts();
  if (data.hosts && data.hosts[id]) {
    delete data.hosts[id];
    saveKnownHosts(data);
    return true;
  }
  return false;
}
