import fs from 'node:fs';
import crypto from 'node:crypto';
import { loadKnownHosts, saveKnownHosts } from './store.js';

export function fingerprintOf(key) {
  return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

export function keyTypeOf(key) {
  try {
    const len = key.readUInt32BE(0);
    if (len <= 0 || len > 64) return 'unknown';
    return key.toString('ascii', 4, 4 + len);
  } catch {
    return 'unknown';
  }
}

export function buildAuth(auth = {}) {
  const method = ['password', 'publickey', 'keyboard-interactive', 'agent', 'auto'].includes(auth.method)
    ? auth.method
    : 'password';
  const opts = {};
  if (method === 'publickey') {
    let pem = typeof auth.privateKey === 'string' ? auth.privateKey : '';
    if (!pem && typeof auth.keyPath === 'string' && auth.keyPath.trim()) {
      try {
        pem = fs.readFileSync(auth.keyPath.trim(), 'utf8');
      } catch {
        throw new Error(`无法读取私钥文件：${auth.keyPath}`);
      }
    }
    if (!pem) throw new Error('公钥认证需要指定私钥文件');
    opts.privateKey = pem;
    if (auth.passphrase) opts.passphrase = String(auth.passphrase);
    if (auth.password) opts.password = String(auth.password);
  } else if (method === 'agent') {
    opts.agent =
      process.env.SSH_AUTH_SOCK ||
      (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
    if (!opts.agent) throw new Error('未找到 SSH agent');
  } else {
    opts.password = typeof auth.password === 'string' ? auth.password : '';
  }
  return { method, opts };
}

/**
 * Trust-on-first-use host key verification shared by terminal sessions and
 * the agent monitor. Returns { ok, fingerprint } and reports the decision via
 * onEvent so the UI can show a toast.
 */
export function verifyHostKey({ host, port, key, acceptNewHostKey = false, onEvent }) {
  const id = `${host}:${port}`;
  const fingerprint = fingerprintOf(key);
  const keyType = keyTypeOf(key);
  const known = loadKnownHosts();
  const entry = known.hosts ? known.hosts[id] : undefined;

  if (!entry) {
    known.hosts[id] = { fingerprint, keyType, addedAt: Date.now() };
    saveKnownHosts(known);
    if (onEvent) onEvent({ action: 'added', id, fingerprint, keyType });
    return { ok: true, fingerprint };
  }
  if (entry.fingerprint === fingerprint) return { ok: true, fingerprint };

  if (acceptNewHostKey) {
    known.hosts[id] = { fingerprint, keyType, addedAt: Date.now() };
    saveKnownHosts(known);
    if (onEvent) onEvent({ action: 'changed', id, fingerprint, keyType });
    return { ok: true, fingerprint };
  }

  if (onEvent) onEvent({ action: 'mismatch', id, fingerprint, keyType, known: entry.fingerprint });
  return {
    ok: false,
    fingerprint,
    error: `主机密钥已变更（${id}），新指纹 ${fingerprint}。若确认服务器已更换密钥，请勾选“接受新的主机密钥”后重试。`,
  };
}
