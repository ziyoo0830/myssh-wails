import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import ssh2 from 'ssh2';
import { ensureDataDirs, LOG_DIR } from './store.js';
import { buildAuth, verifyHostKey } from './ssh-auth.js';
import { mapError } from './ssh.js';

const { Client } = ssh2;

/**
 * Per-pane replay buffer limit, measured in stored bytes.
 *
 * 缓冲里存的是原始 Buffer 而不是 base64 字符串：
 * base64 比原数据大 1/3，24 MB 的额度如果按 base64 存，
 * 实际要吃掉 32 MB 内存。改成存原始字节、发送时才转 base64，
 * 同样的额度能多存 1/3 的历史。
 */
export const MAX_BUFFER_BYTES = 1 * 1024 * 1024;
/** Total replay-buffer budget across every server-side pane. */
export const MAX_TOTAL_BUFFER_BYTES = 24 * 1024 * 1024;
/** Hard cap on concurrently open (not yet closed) server panes. */
export const MAX_PANES = 32;
const MAX_SFTP_FILE = 64 * 1024 * 1024;
/** 分块上传上下文：uploadId -> 写入流（避免整文件读进内存） */
const openUploads = new Map();
const panes = new Map();

function storedCost(chunk) {
  if (chunk && typeof chunk.cost === 'number') return chunk.cost;
  // 优先按原始字节算成本；老格式（只有 b64）回退到字符串长度
  if (chunk && typeof chunk.size === 'number') return chunk.size;
  return chunk && chunk.b64 ? chunk.b64.length : 0;
}

/** Stored bytes currently held by one pane's replay buffer. */
export function bufferBytesOf(pane) {
  let total = 0;
  for (const chunk of pane.buffer) total += storedCost(chunk);
  return total;
}

/**
 * Drop the oldest chunks until the pane is back under `maxBytes`.
 * The newest chunk is always kept, even if it alone exceeds the limit: losing
 * the live output would be worse than briefly overshooting the budget.
 */
export function trimBuffer(pane, maxBytes = MAX_BUFFER_BYTES) {
  let dropped = 0;
  while (pane.bufferBytes > maxBytes && pane.buffer.length > 1) {
    const oldest = pane.buffer.shift();
    pane.bufferBytes -= storedCost(oldest);
    dropped += 1;
  }
  if (!Number.isFinite(pane.bufferBytes) || pane.bufferBytes < 0) pane.bufferBytes = 0;
  return dropped;
}

/**
 * Append one output chunk to a pane's replay buffer and trim it back under the
 * per-pane budget. Exported so the eviction behaviour can be unit-tested
 * without a real SSH connection.
 */
export function appendBufferChunk(pane, chunk) {
  pane.seq = (pane.seq || 0) + 1;
  /*
   * 只存原始字节，不预转 base64。
   * 以前每次追加都要 toString('base64') 生成一个 1.33 倍的字符串并常驻，
   * 现在省下这 33%，发送时才按需转换。
   */
  const entry = { seq: pane.seq, buf: chunk, size: chunk.length, cost: chunk.length };
  pane.buffer.push(entry);
  pane.bufferBytes = (pane.bufferBytes || 0) + entry.cost;
  trimBuffer(pane, MAX_BUFFER_BYTES);
  return entry;
}

/** 取一个缓冲条目的 base64 内容（按需转换，不常驻）。 */
export function chunkBase64(entry) {
  if (!entry) return '';
  if (typeof entry.b64 === 'string') return entry.b64; // 兼容老格式
  if (entry.buf) return entry.buf.toString('base64');
  return '';
}

/** Stored bytes across every pane currently in the registry. */
export function totalBufferBytes() {
  let total = 0;
  for (const pane of panes.values()) total += Number(pane.bufferBytes) || 0;
  return total;
}

/**
 * Keep the whole registry under MAX_TOTAL_BUFFER_BYTES by evicting the oldest
 * chunk of the largest pane, repeatedly. Each pane always keeps its newest
 * chunk, so the guard can only reduce memory down to `panes.size` chunks.
 * Returns the number of evicted chunks.
 */
export function enforceTotalBufferLimit(maxTotal = MAX_TOTAL_BUFFER_BYTES) {
  let total = totalBufferBytes();
  let dropped = 0;
  let guard = 0;
  while (total > maxTotal && guard < 100000) {
    guard += 1;
    let largest = null;
    for (const pane of panes.values()) {
      if (pane.buffer.length <= 1) continue;
      if (!largest || pane.bufferBytes > largest.bufferBytes) largest = pane;
    }
    if (!largest) break;
    const oldest = largest.buffer.shift();
    const cost = storedCost(oldest);
    largest.bufferBytes = Math.max(0, largest.bufferBytes - cost);
    total -= cost;
    dropped += 1;
  }
  return dropped;
}

/** Number of panes that count against MAX_PANES (everything still in the map). */
export function activePaneCount() {
  return panes.size;
}

/**
 * Drop panes that are already closed and have no client attached. Their replay
 * buffer is released at the same time. Returns the number of pruned panes.
 */
export function pruneClosedPanes() {
  let pruned = 0;
  for (const pane of panes.values()) {
    if (pane.status !== 'closed' || pane.clients.size > 0) continue;
    pane.buffer = [];
    pane.bufferBytes = 0;
    panes.delete(pane.id);
    pruned += 1;
  }
  return pruned;
}

/**
 * Throw a typed error when the pane cap has been reached. Closed, unattached
 * panes are pruned first so long-running sessions do not leak registry slots.
 */
export function checkPaneCapacity(maxPanes = MAX_PANES) {
  if (panes.size < maxPanes) return;
  pruneClosedPanes();
  if (panes.size < maxPanes) return;
  const err = new Error(`服务端窗格数量已达上限（${maxPanes}），请先关闭不再使用的窗格`);
  err.code = 'pane_limit';
  err.maxPanes = maxPanes;
  throw err;
}

/** Test-only hook: direct access to the registry so limits can be exercised. */
export const __testing = {
  panes,
  reset() {
    panes.clear();
  },
};

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]/g;

export function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

function clamp(value, lo, hi, dflt) {
  const n = Number(value);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function paneInfo(pane) {
  return {
    paneId: pane.id,
    title: pane.title,
    host: pane.host,
    port: pane.port,
    username: pane.username,
    status: pane.status,
    agent: pane.agent,
    createdAt: pane.createdAt,
    lastActivity: pane.lastActivity,
    clients: pane.clients.size,
    error: pane.error || null,
    config: {
      host: pane.host,
      port: pane.port,
      username: pane.username,
      name: pane.title,
      term: pane.config.term || 'xterm-256color',
    },
  };
}

class Pane {
  constructor(config) {
    this.id = 'pane_' + crypto.randomBytes(4).toString('hex');
    this.config = config;
    this.title = config.name || `${config.username}@${config.host}`;
    this.host = String(config.host || '');
    this.port = Number(config.port) || 22;
    this.username = String(config.username || '');
    this.status = 'connecting';
    this.error = null;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.clients = new Set();
    this.buffer = [];
    this.bufferBytes = 0;
    this.seq = 0;
    this.agent = null;
    this.client = null;
    this.shell = null;
    this.sftp = null;
    this.logStream = null;
    this.logPath = null;
    this.hostKeyError = null;
    this.oscTail = '';
  }

  send(obj) {
    for (const ws of this.clients) {
      try {
        if (ws.readyState === 1) ws.send(JSON.stringify(obj));
      } catch {
        /* ignore */
      }
    }
  }

  broadcastData(chunk) {
    this.scanOsc(chunk);
    const entry = appendBufferChunk(this, chunk);
    enforceTotalBufferLimit();
    this.lastActivity = Date.now();
    this.send({ type: 'data', b64: chunkBase64(entry), seq: entry.seq });
    this.writeLog(chunk);
  }

  scanOsc(chunk) {
    const text = this.oscTail + chunk.toString('utf8');
    const re = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let match;
    let consumed = 0;
    while ((match = re.exec(text))) {
      const info = {};
      for (const part of match[1].split(':')) {
        const idx = part.indexOf('=');
        if (idx > 0) info[part.slice(0, idx)] = part.slice(idx + 1);
      }
      this.setAgent({ state: info.state || 'working', app: info.app || 'agent', source: 'osc' });
      consumed = re.lastIndex;
    }
    // Keep only the unparsed tail: a complete OSC 7501 must not be matched
    // again (and re-broadcast) on every following chunk.
    const rest = text.slice(consumed);
    this.oscTail = rest.length > 512 ? rest.slice(-512) : rest;
  }

  attach(ws) {
    this.clients.add(ws);
    ws.send(
      JSON.stringify({
        type: 'pane',
        ...paneInfo(this),
        replay: true,
      })
    );
    for (const chunk of this.buffer) {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'data', b64: chunkBase64(chunk), seq: chunk.seq, replay: true }));
      }
    }
    if (this.agent) {
      ws.send(JSON.stringify({ type: 'agent', ...this.agent }));
    }
  }

  detach(ws) {
    this.clients.delete(ws);
  }

  write(data) {
    if (!this.shell) return;
    try {
      this.shell.write(data);
    } catch (err) {
      this.send({ type: 'error', message: mapError(err) });
    }
  }

  resize(cols, rows) {
    if (!this.shell) return;
    try {
      this.shell.setWindow(rows, cols, 0, 0);
    } catch {
      /* ignore */
    }
  }

  writeLog(chunk) {
    if (!this.logStream) return;
    try {
      this.logStream.write(chunk);
    } catch {
      /* ignore */
    }
  }

  async setLogging(enabled) {
    if (!enabled) {
      if (this.logStream) {
        try {
          this.logStream.end();
        } catch {
          /* ignore */
        }
      }
      this.logStream = null;
      this.logPath = null;
      this.send({ type: 'log', enabled: false });
      return;
    }
    if (this.logStream) {
      this.send({ type: 'log', enabled: true, path: this.logPath });
      return;
    }
    ensureDataDirs();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeHost = (this.host || 'session').replace(/[^a-zA-Z0-9._-]/g, '_');
    this.logPath = path.join(LOG_DIR, `${safeHost}_${this.port}_${stamp}.log`);
    this.logStream = fs.createWriteStream(this.logPath, { flags: 'a' });
    this.send({ type: 'log', enabled: true, path: this.logPath });
  }

  setAgent(agent) {
    const state = agent.state || 'unknown';
    const kind = agent.kind || agent.app || '';
    if (state === 'unknown' || !kind) {
      const had = Boolean(this.agent);
      this.agent = null;
      if (had) this.send({ type: 'agent', state: 'unknown', kind: '', source: agent.source || 'client' });
      return;
    }
    const prev = this.agent;
    this.agent = {
      kind,
      label: agent.label || kind,
      state,
      source: agent.source || 'client',
      message: agent.message || agent.msg || '',
      evidence: agent.evidence || null,
      at: Date.now(),
      since: prev && prev.state === state ? prev.since : Date.now(),
    };
    this.send({ type: 'agent', ...this.agent });
  }

  close(reason = '窗格已关闭') {
    if (this.shell) {
      try {
        this.shell.end();
      } catch {
        /* ignore */
      }
    }
    if (this.client) {
      try {
        this.client.end();
      } catch {
        /* ignore */
      }
    }
    if (this.logStream) {
      try {
        this.logStream.end();
      } catch {
        /* ignore */
      }
    }
    this.status = 'closed';
    this.send({ type: 'closed', reason });
    for (const ws of this.clients) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    panes.delete(this.id);
  }
}

export function createPane(config, opts = {}) {
  checkPaneCapacity();
  const pane = new Pane(config);
  panes.set(pane.id, pane);

  let auth;
  try {
    auth = buildAuth(config.auth || {});
  } catch (err) {
    pane.status = 'error';
    pane.error = err.message;
    pane.send({ type: 'status', state: 'error', message: err.message });
    return pane;
  }

  const c = new Client();
  pane.client = c;
  pane.send({ type: 'status', state: 'connecting' });

  c.on('ready', () => {
    pane.status = 'connected';
    pane.send({ type: 'status', state: 'connected' });
    const cols = clamp(opts.cols || config.cols, 20, 500, 100);
    const rows = clamp(opts.rows || config.rows, 5, 300, 30);
    c.shell({ term: config.term || 'xterm-256color', cols, rows }, (err, stream) => {
      if (err) {
        pane.status = 'error';
        pane.error = mapError(err);
        pane.send({ type: 'error', message: '无法打开 shell：' + pane.error });
        return;
      }
      pane.shell = stream;
      stream.on('data', (chunk) => pane.broadcastData(chunk));
      if (stream.stderr) stream.stderr.on('data', (chunk) => pane.broadcastData(chunk));
      stream.on('close', () => {
        if (pane.status !== 'closed') {
          pane.status = 'closed';
          pane.send({ type: 'closed', reason: '远程会话已结束' });
        }
      });
      if (config.logging && config.logging.enabled) pane.setLogging(true).catch(() => {});
    });
  });

  c.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
    finish(prompts.map(() => String((config.auth && config.auth.password) || '')));
  });
  c.on('error', (err) => {
    pane.status = 'error';
    pane.error = pane.hostKeyError || mapError(err);
    pane.send({ type: 'error', message: pane.error });
    pane.send({ type: 'status', state: 'error', message: pane.error });
  });
  c.on('close', () => {
    if (pane.status !== 'closed' && pane.status !== 'error') {
      pane.status = 'closed';
      pane.send({ type: 'closed', reason: '连接已断开' });
    }
  });

  try {
    c.connect({
      host: pane.host,
      port: pane.port,
      username: pane.username,
      readyTimeout: 25000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      tryKeyboard: auth.method === 'keyboard-interactive' || auth.method === 'auto',
      hostVerifier: (key) => {
        const result = verifyHostKey({
          host: pane.host,
          port: pane.port,
          key,
          acceptNewHostKey: Boolean(config.acceptNewHostKey),
          onEvent: (event) => pane.send({ type: 'hostkey', ...event }),
        });
        if (!result.ok) pane.hostKeyError = result.error;
        return result.ok;
      },
      ...auth.opts,
    });
  } catch (err) {
    pane.status = 'error';
    pane.error = mapError(err);
    pane.send({ type: 'error', message: pane.error });
  }
  return pane;
}

export function getPane(paneId) {
  return panes.get(paneId) || null;
}

export function listPanes() {
  return [...panes.values()].map(paneInfo);
}

export function closePane(paneId) {
  const pane = panes.get(paneId);
  if (!pane) return false;
  pane.close('窗格已关闭');
  return true;
}

export function paneRead(paneId, lines = 80) {
  const pane = panes.get(paneId);
  if (!pane) throw new Error('窗格不存在');
  // Decode once so multi-byte characters split across chunks stay intact.
  const text = Buffer.concat(
    pane.buffer.map((chunk) => (chunk.buf ? chunk.buf : Buffer.from(chunk.b64 || '', 'base64')))
  ).toString('utf8');
  const plain = stripAnsi(text);
  const rows = plain.split(/\r?\n/);
  return rows.slice(-clamp(lines, 1, 2000, 80)).join('\n');
}

export function paneInput(paneId, data) {
  const pane = panes.get(paneId);
  if (!pane) throw new Error('窗格不存在');
  pane.write(String(data || ''));
}

const KEYS = {
  esc: '\x1b',
  escape: '\x1b',
  enter: '\r',
  return: '\r',
  tab: '\t',
  space: ' ',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  backspace: '\x7f',
  delete: '\x1b[3~',
  'ctrl+c': '\x03',
  'ctrl+d': '\x04',
  'ctrl+l': '\x0c',
  'ctrl+z': '\x1a',
};

export function paneKeys(paneId, keys) {
  const list = Array.isArray(keys) ? keys : [keys];
  const data = list
    .map((key) => {
      const lower = String(key || '').toLowerCase();
      if (KEYS[lower]) return KEYS[lower];
      if (/^ctrl\+[a-z]$/.test(lower)) return String.fromCharCode(lower.charCodeAt(5) - 96);
      return String(key || '');
    })
    .join('');
  paneInput(paneId, data);
}

export function paneSetAgent(paneId, agent) {
  const pane = panes.get(paneId);
  if (!pane) return;
  pane.setAgent({
    kind: agent.kind || agent.app || 'agent',
    label: agent.label || '',
    state: agent.state || 'unknown',
    source: agent.source || 'client',
    message: agent.message || agent.msg || '',
    evidence: agent.evidence || null,
  });
}

export async function waitAgentState(paneId, until = ['idle', 'done', 'blocked'], timeoutMs = 60000) {
  const pane = panes.get(paneId);
  if (!pane) throw new Error('窗格不存在');
  const wanted = new Set(until);
  const deadline = Date.now() + clamp(timeoutMs, 1000, 300000, 60000);
  while (Date.now() < deadline) {
    if (pane.agent && wanted.has(pane.agent.state)) return pane.agent;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('等待代理状态超时');
}

/* ------------------------------ SFTP ------------------------------ */

function call(fn, ...args) {
  return new Promise((resolve, reject) => {
    fn(...args, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

async function getSftp(pane) {
  if (pane.sftp) return pane.sftp;
  if (!pane.client) throw new Error('尚未建立 SSH 连接');
  return new Promise((resolve, reject) => {
    pane.client.sftp((err, sftp) => {
      if (err) return reject(err);
      pane.sftp = sftp;
      resolve(sftp);
    });
  });
}

async function handleSftp(pane, msg) {
  const op = String(msg.op || '');
  const base = { type: 'sftp', op, id: msg.id };
  try {
    const sftp = await getSftp(pane);
    switch (op) {
      case 'realpath': {
        const p = await call(sftp.realpath.bind(sftp), msg.path || '.');
        pane.send({ ...base, ok: true, path: p });
        break;
      }
      case 'list': {
        const dir = String(msg.path || '.');
        const list = await call(sftp.readdir.bind(sftp), dir);
        const entries = list
          .map((e) => ({
            name: e.filename,
            longname: e.longname,
            type: e.attrs && e.attrs.isDirectory() ? 'd' : e.attrs && e.attrs.isSymbolicLink() ? 'l' : '-',
            size: Number((e.attrs && e.attrs.size) || 0),
            mtime: Number((e.attrs && e.attrs.mtime) || 0) * 1000,
            mode: Number((e.attrs && e.attrs.mode) || 0),
          }))
          .sort((a, b) => {
            if ((a.type === 'd') !== (b.type === 'd')) return a.type === 'd' ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
        pane.send({ ...base, ok: true, path: dir, entries });
        break;
      }
      case 'download': {
        const file = String(msg.path || '');
        if (!file) throw new Error('缺少文件路径');
        const stream = sftp.createReadStream(file);
        const chunks = [];
        let size = 0;
        let failed = null;
        await new Promise((resolve, reject) => {
          stream.on('data', (chunk) => {
            if (failed) return;
            size += chunk.length;
            if (size > MAX_SFTP_FILE) {
              failed = new Error('文件超过 64MB 限制');
              stream.destroy();
              return;
            }
            chunks.push(chunk);
          });
          stream.on('end', () => (failed ? reject(failed) : resolve()));
          stream.on('error', (err) => reject(err));
        });
        pane.send({
          ...base,
          ok: true,
          path: file,
          name: path.posix.basename(file),
          size,
          data: Buffer.concat(chunks).toString('base64'),
        });
        break;
      }
      case 'upload': {
        const file = String(msg.path || '');
        const buf = Buffer.from(String(msg.data || ''), 'base64');
        if (!file) throw new Error('缺少目标路径');
        if (buf.length > MAX_SFTP_FILE) throw new Error('文件超过 64MB 限制');
        await call(sftp.writeFile.bind(sftp), file, buf);
        pane.send({ ...base, ok: true, path: file, size: buf.length });
        break;
      }
      case 'mkdir': {
        await call(sftp.mkdir.bind(sftp), String(msg.path || ''), { mode: 0o755 });
        pane.send({ ...base, ok: true, path: msg.path });
        break;
      }
      case 'remove': {
        const target = String(msg.path || '');
        const stat = await call(sftp.stat.bind(sftp), target);
        if (stat.isDirectory()) await call(sftp.rmdir.bind(sftp), target);
        else await call(sftp.unlink.bind(sftp), target);
        pane.send({ ...base, ok: true, path: target });
        break;
      }
      case 'rename': {
        await call(sftp.rename.bind(sftp), String(msg.from || ''), String(msg.to || ''));
        pane.send({ ...base, ok: true, from: msg.from, to: msg.to });
        break;
      }
      case 'read-chunk': {
        const file = String(msg.path || '');
        const start = Number(msg.offset) || 0;
        const length = Math.max(1, Math.min(Number(msg.length) || 8 * 1024 * 1024, 32 * 1024 * 1024));
        const parts = [];
        let size = 0;
        await new Promise((resolve, reject) => {
          const stream = sftp.createReadStream(file, { start, end: start + length - 1 });
          stream.on('data', (c) => { parts.push(c); size += c.length; });
          stream.on('end', resolve);
          stream.on('error', reject);
        });
        pane.send({ ...base, ok: true, offset: start, size, data: Buffer.concat(parts).toString('base64') });
        break;
      }
      case 'write-open': {
        const target = String(msg.path || '');
        const uploadId = String(msg.uploadId || '');
        if (!target || !uploadId) throw new Error('missing path or uploadId');
        const stream = sftp.createWriteStream(target);
        openUploads.set(uploadId, { stream, size: 0, path: target });
        pane.send({ ...base, ok: true, uploadId });
        break;
      }
      case 'write-chunk': {
        const ctx = openUploads.get(String(msg.uploadId || ''));
        if (!ctx) throw new Error('upload not open');
        const buf = Buffer.from(String(msg.data || ''), 'base64');
        await new Promise((resolve, reject) => {
          ctx.stream.write(buf, (err) => (err ? reject(err) : resolve()));
        });
        ctx.size += buf.length;
        pane.send({ ...base, ok: true, size: ctx.size });
        break;
      }
      case 'write-close': {
        const uploadId = String(msg.uploadId || '');
        const ctx = openUploads.get(uploadId);
        if (!ctx) throw new Error('upload not open');
        await new Promise((resolve, reject) => {
          ctx.stream.on('close', resolve);
          ctx.stream.on('error', reject);
          ctx.stream.end();
        });
        openUploads.delete(uploadId);
        pane.send({ ...base, ok: true, path: ctx.path, size: ctx.size });
        break;
      }
      default:
        throw new Error(`不支持的 SFTP 操作：${op}`);
    }
  } catch (err) {
    pane.send({ ...base, ok: false, error: mapError(err) });
  }
}

export function handlePaneSocket(ws) {
  let pane = null;

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'create': {
        const config = msg.config || {};
        try {
          pane = createPane(config, { cols: msg.cols, rows: msg.rows });
        } catch (err) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message: err.message || '创建窗格失败',
              code: err.code || 'pane_create_failed',
            })
          );
          return;
        }
        pane.attach(ws);
        break;
      }
      case 'attach': {
        const target = getPane(msg.paneId);
        if (!target) {
          ws.send(JSON.stringify({ type: 'error', message: '窗格不存在或已结束', code: 'pane_not_found' }));
          return;
        }
        pane = target;
        pane.attach(ws);
        break;
      }
      case 'input':
        if (pane) pane.write(String(msg.data || ''));
        break;
      case 'input-b64':
        if (pane) pane.write(Buffer.from(String(msg.b64 || ''), 'base64'));
        break;
      case 'resize':
        if (pane) pane.resize(clamp(msg.cols, 20, 500, 80), clamp(msg.rows, 2, 300, 24));
        break;
      case 'close':
        if (pane) pane.close('窗格已关闭');
        pane = null;
        break;
      case 'log':
        if (pane) await pane.setLogging(Boolean(msg.enabled));
        break;
      case 'sftp':
        if (pane) await handleSftp(pane, msg);
        break;
      case 'agent-status':
        if (pane) paneSetAgent(pane.id, msg);
        break;
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
      default:
        break;
    }
  });

  ws.on('close', () => {
    if (pane) pane.detach(ws);
  });
  ws.on('error', () => {
    if (pane) pane.detach(ws);
  });
}
