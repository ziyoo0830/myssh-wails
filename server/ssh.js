import fs from 'node:fs';
import path from 'node:path';
import ssh2 from 'ssh2';
import { ensureDataDirs, LOG_DIR } from './store.js';
import { buildAuth, verifyHostKey } from './ssh-auth.js';

const { Client } = ssh2;

const MAX_SFTP_FILE = 64 * 1024 * 1024;
/** 分块上传上下文：uploadId -> 写入流（避免整文件读进内存） */
const openUploads = new Map();
const MAX_SFTP_ENTRIES = 5000;

function clamp(value, lo, hi, dflt) {
  const n = Number(value);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

export function mapError(err) {
  const message = String(err && err.message ? err.message : err || '');
  const code = String((err && err.code) || '');
  if (code === 'ECONNREFUSED') return '连接被拒绝：目标主机端口未开放或 SSH 服务未启动';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '无法解析主机名，请检查地址或 DNS';
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET') return '连接超时或网络中断';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '目标主机不可达';
  if (/All configured authentication methods failed/i.test(message)) return '认证失败：用户名、密码或密钥不正确';
  if (/Host denied/i.test(message)) return '主机密钥验证失败';
  if (/Cannot parse privateKey/i.test(message)) return '无法解析私钥文件（请使用 OpenSSH 或 PEM 格式）';
  if (/Encrypted private key/i.test(message)) return '私钥已加密，请提供口令';
  if (/Timed out while waiting for handshake/i.test(message)) return 'SSH 握手超时，请检查网络或服务器负载';
  if (/no matching host key format/i.test(message)) return '服务器不支持当前主机密钥算法';
  return message || 'SSH 连接失败';
}

function call(fn, ...args) {
  return new Promise((resolve, reject) => {
    fn(...args, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

export function attachSshSession(ws) {
  let client = null;
  let shellStream = null;
  let sftpClient = null;
  let logStream = null;
  let logPath = null;
  let hostKeyError = null;
  const meta = { host: '', port: 22, username: '' };

  const send = (obj) => {
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify(obj));
    } catch {
      /* socket already gone */
    }
  };

  function dispose() {
    try {
      if (shellStream) shellStream.end();
    } catch {
      /* ignore */
    }
    try {
      if (client) client.end();
    } catch {
      /* ignore */
    }
    if (logStream) {
      try {
        logStream.end();
      } catch {
        /* ignore */
      }
    }
    shellStream = null;
    client = null;
    sftpClient = null;
    logStream = null;
    logPath = null;
  }

  function teardown(reason) {
    const had = Boolean(client || shellStream);
    dispose();
    if (had) send({ type: 'closed', reason });
  }

  function openSession(cfg) {
    dispose();
    hostKeyError = null;
    const host = String(cfg.host || '').trim();
    const port = clamp(cfg.port, 1, 65535, 22);
    const username = String(cfg.username || '').trim();
    if (!host) return send({ type: 'error', message: '主机名不能为空' });
    if (!username) return send({ type: 'error', message: '用户名不能为空' });

    meta.host = host;
    meta.port = port;
    meta.username = username;

    let auth;
    try {
      auth = buildAuth(cfg.auth || {});
    } catch (err) {
      return send({ type: 'error', message: err.message });
    }

    const connOpts = {
      host,
      port,
      username,
      readyTimeout: 25000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      tryKeyboard: auth.method === 'keyboard-interactive' || auth.method === 'auto',
      hostVerifier: (key) => {
        const result = verifyHostKey({
          host,
          port,
          key,
          acceptNewHostKey: Boolean(cfg.acceptNewHostKey),
          onEvent: (event) => send({ type: 'hostkey', ...event }),
        });
        if (!result.ok) hostKeyError = result.error;
        return result.ok;
      },
      ...auth.opts,
    };

    const c = new Client();
    client = c;
    send({ type: 'status', state: 'connecting', host, port, username, auth: auth.method });

    c.on('ready', () => {
      send({
        type: 'status',
        state: 'connected',
        info: {
          host,
          port,
          username,
          auth: auth.method,
          serverVersion: c._remoteVer || '',
        },
      });
      openShell(cfg, c);
    });

    c.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      const answers = prompts.map(() => String((cfg.auth && cfg.auth.password) || ''));
      finish(answers);
    });

    c.on('error', (err) => {
      const message = hostKeyError || mapError(err);
      send({ type: 'error', message });
      teardown(message);
    });

    c.on('close', () => {
      if (client === c) {
        client = null;
        teardown('连接已断开');
      }
    });

    c.connect(connOpts);
  }

  function openShell(cfg, c) {
    const cols = clamp(cfg.cols, 20, 500, 100);
    const rows = clamp(cfg.rows, 5, 300, 30);
    c.shell({ term: cfg.term || 'xterm-256color', cols, rows }, (err, stream) => {
      if (err) {
        send({ type: 'error', message: '无法打开 shell：' + mapError(err) });
        return;
      }
      shellStream = stream;
      stream.on('data', (chunk) => {
        send({ type: 'data', b64: chunk.toString('base64') });
        writeLog(chunk);
      });
      if (stream.stderr) {
        stream.stderr.on('data', (chunk) => {
          send({ type: 'data', b64: chunk.toString('base64') });
          writeLog(chunk);
        });
      }
      stream.on('close', () => {
        if (shellStream === stream) {
          shellStream = null;
          send({ type: 'closed', reason: '远程会话已结束' });
        }
      });
      send({ type: 'shell-open' });
      if (cfg.logging && cfg.logging.enabled) setLogging(true).catch(() => {});
    });
  }

  function writeLog(chunk) {
    if (!logStream) return;
    try {
      logStream.write(chunk);
    } catch {
      /* ignore */
    }
  }

  async function setLogging(enabled) {
    if (!enabled) {
      if (logStream) {
        try {
          logStream.end();
        } catch {
          /* ignore */
        }
      }
      logStream = null;
      logPath = null;
      send({ type: 'log', enabled: false });
      return;
    }
    if (logStream) {
      send({ type: 'log', enabled: true, path: logPath });
      return;
    }
    ensureDataDirs();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeHost = (meta.host || 'session').replace(/[^a-zA-Z0-9._-]/g, '_');
    logPath = path.join(LOG_DIR, `${safeHost}_${meta.port}_${stamp}.log`);
    logStream = fs.createWriteStream(logPath, { flags: 'a' });
    send({ type: 'log', enabled: true, path: logPath });
  }

  function sftpGet() {
    if (sftpClient) return Promise.resolve(sftpClient);
    if (!client) return Promise.reject(new Error('尚未建立 SSH 连接'));
    return new Promise((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) return reject(err);
        sftpClient = sftp;
        resolve(sftp);
      });
    });
  }

  async function handleSftp(msg) {
    const op = String(msg.op || '');
    const base = { type: 'sftp', op, id: msg.id };
    try {
      const sftp = await sftpGet();
      switch (op) {
        case 'realpath': {
          const p = await call(sftp.realpath.bind(sftp), msg.path || '.');
          send({ ...base, ok: true, path: p });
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
              uid: e.attrs ? e.attrs.uid : undefined,
              gid: e.attrs ? e.attrs.gid : undefined,
            }))
            .sort((a, b) => {
              if ((a.type === 'd') !== (b.type === 'd')) return a.type === 'd' ? -1 : 1;
              return a.name.localeCompare(b.name);
            })
            .slice(0, MAX_SFTP_ENTRIES);
          send({ ...base, ok: true, path: dir, entries });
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
                failed = new Error('文件超过 64MB 限制，无法通过浏览器下载');
                stream.destroy();
                return;
              }
              chunks.push(chunk);
            });
            stream.on('end', () => (failed ? reject(failed) : resolve()));
            stream.on('error', (err) => reject(err));
          });
          const name = path.posix.basename(file);
          send({
            ...base,
            ok: true,
            path: file,
            name,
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
          send({ ...base, ok: true, path: file, size: buf.length });
          break;
        }
        case 'mkdir': {
          await call(sftp.mkdir.bind(sftp), String(msg.path || ''), { mode: 0o755 });
          send({ ...base, ok: true, path: msg.path });
          break;
        }
        case 'remove': {
          const target = String(msg.path || '');
          const stat = await call(sftp.stat.bind(sftp), target);
          if (stat.isDirectory()) await call(sftp.rmdir.bind(sftp), target);
          else await call(sftp.unlink.bind(sftp), target);
          send({ ...base, ok: true, path: target });
          break;
        }
        case 'rename': {
          await call(sftp.rename.bind(sftp), String(msg.from || ''), String(msg.to || ''));
          send({ ...base, ok: true, from: msg.from, to: msg.to });
          break;
        }
        case 'chmod': {
          await call(sftp.chmod.bind(sftp), String(msg.path || ''), Number(msg.mode) || 0o644);
          send({ ...base, ok: true, path: msg.path });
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
        send({ ...base, ok: true, offset: start, size, data: Buffer.concat(parts).toString('base64') });
        break;
      }
      case 'write-open': {
        const target = String(msg.path || '');
        const uploadId = String(msg.uploadId || '');
        if (!target || !uploadId) throw new Error('missing path or uploadId');
        const stream = sftp.createWriteStream(target);
        openUploads.set(uploadId, { stream, size: 0, path: target });
        send({ ...base, ok: true, uploadId });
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
        send({ ...base, ok: true, size: ctx.size });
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
        send({ ...base, ok: true, path: ctx.path, size: ctx.size });
        break;
      }
      default:
          throw new Error(`不支持的 SFTP 操作：${op}`);
      }
    } catch (err) {
      send({ ...base, ok: false, error: mapError(err) });
    }
  }

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    try {
      switch (msg.type) {
        case 'open':
          openSession(msg.config || {});
          break;
        case 'data':
          if (shellStream && typeof msg.data === 'string') shellStream.write(msg.data);
          break;
        case 'resize':
          if (shellStream) shellStream.setWindow(clamp(msg.rows, 2, 300, 24), clamp(msg.cols, 20, 500, 80), 0, 0);
          break;
        case 'signal':
          if (shellStream) shellStream.signal(String(msg.signal || 'INT'));
          break;
        case 'log':
          await setLogging(Boolean(msg.enabled));
          break;
        case 'sftp':
          await handleSftp(msg);
          break;
        case 'close':
          teardown('已断开连接');
          break;
        case 'ping':
          send({ type: 'pong', t: Date.now() });
          break;
        default:
          break;
      }
    } catch (err) {
      send({ type: 'error', message: mapError(err) });
    }
  });

  ws.on('close', dispose);
  ws.on('error', dispose);
}
