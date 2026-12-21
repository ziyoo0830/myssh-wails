import React, { useState } from 'react';
import {
  closeDialog,
  saveSession,
  openSession,
  defaultSession,
  toast,
} from '../../store.js';
import DialogShell from './DialogShell.jsx';

export const AUTH_METHODS = [
  { value: 'password', label: '密码' },
  { value: 'publickey', label: '公钥（私钥文件）' },
  { value: 'keyboard-interactive', label: '键盘交互' },
  { value: 'agent', label: 'SSH Agent' },
  { value: 'auto', label: '自动尝试' },
];

function emptyAuth(method = 'password') {
  return { method, password: '', keyPath: '', passphrase: '' };
}

export default function QuickConnectDialog({ dialog }) {
  const props = dialog.props || {};
  const folders = props.folders || [];
  const prefill = props.prefill || {};

  const [host, setHost] = useState(prefill.host || '');
  const [port, setPort] = useState(String(prefill.port || 22));
  const [username, setUsername] = useState(prefill.username || '');
  const [auth, setAuth] = useState(() => ({ ...emptyAuth(), ...(prefill.auth || {}) }));
  const [save, setSave] = useState(false);
  const [name, setName] = useState(prefill.name || '');
  const [folderId, setFolderId] = useState(prefill.folderId || '');
  const [acceptNewHostKey, setAcceptNewHostKey] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const defaultName = () => `${username.trim() || 'user'}@${host.trim() || 'host'}`;

  const patchAuth = (patch) => setAuth((prev) => ({ ...prev, ...patch }));

  const readConfig = () => {
    const cfg = defaultSession({
      name: name.trim() || defaultName(),
      host: host.trim(),
      port: Number(port) || 22,
      username: username.trim(),
      auth: {
        method: auth.method,
        password: auth.password,
        keyPath: auth.keyPath.trim(),
        passphrase: auth.passphrase,
      },
      folderId: folderId || null,
      acceptNewHostKey,
    });
    return cfg;
  };

  const submit = async () => {
    if (busy) return;
    setError('');
    const cfg = readConfig();
    if (!cfg.host) {
      setError('请填写主机名');
      return;
    }
    if (!cfg.username) {
      setError('请填写用户名');
      return;
    }
    if (!Number.isFinite(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
      setError('端口必须在 1 - 65535 之间');
      return;
    }
    if (save && !name.trim()) {
      setError('请填写会话名称');
      return;
    }
    setBusy(true);
    try {
      let session = cfg;
      if (save) {
        session = (await saveSession(cfg)) || cfg;
      }
      closeDialog(dialog.id, true);
      openSession(session);
    } catch (err) {
      setBusy(false);
      toast('连接失败：' + (err && err.message ? err.message : err));
      setError('连接失败：' + (err && err.message ? err.message : err));
    }
  };

  const close = () => closeDialog(dialog.id, false);

  return (
    <DialogShell
      title="快速连接"
      width={520}
      onClose={close}
      closeReason={false}
      onSubmit={submit}
      footer={
        <>
          <button type="button" className="btn" onClick={close}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            连接
          </button>
        </>
      }
    >
      <fieldset>
        <legend>连接</legend>
        <div className="form-row">
          <label>协议</label>
          <select disabled value="ssh2" onChange={() => {}}>
            <option value="ssh2">SSH2</option>
          </select>
        </div>
        <div className="form-row">
          <label>主机名</label>
          <input
            type="text"
            spellCheck={false}
            autoFocus
            placeholder="192.168.1.10 或 example.com"
            value={host}
            onChange={(event) => setHost(event.target.value)}
          />
        </div>
        <div className="form-row">
          <label>端口</label>
          <input type="number" min={1} max={65535} value={port} onChange={(event) => setPort(event.target.value)} />
        </div>
        <div className="form-row">
          <label>用户名</label>
          <input
            type="text"
            spellCheck={false}
            placeholder="root"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </div>
      </fieldset>

      <fieldset>
        <legend>认证</legend>
        <div className="form-row">
          <label>认证方式</label>
          <select value={auth.method} onChange={(event) => patchAuth({ method: event.target.value })}>
            {AUTH_METHODS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        {(auth.method === 'password' || auth.method === 'keyboard-interactive' || auth.method === 'auto') && (
          <div className="form-row">
            <label>密码</label>
            <input
              type="password"
              autoComplete="new-password"
              placeholder="连接时输入"
              value={auth.password}
              onChange={(event) => patchAuth({ password: event.target.value })}
            />
          </div>
        )}
        {(auth.method === 'publickey' || auth.method === 'auto') && (
          <>
            <div className="form-row">
              <label>私钥文件</label>
              <input
                type="text"
                spellCheck={false}
                placeholder="C:\\Users\\me\\.ssh\\id_ed25519"
                value={auth.keyPath}
                onChange={(event) => patchAuth({ keyPath: event.target.value })}
              />
            </div>
            <div className="form-row">
              <label>私钥口令</label>
              <input
                type="password"
                autoComplete="new-password"
                value={auth.passphrase}
                onChange={(event) => patchAuth({ passphrase: event.target.value })}
              />
            </div>
          </>
        )}
        {(auth.method === 'agent' || auth.method === 'auto') && (
          <div className="form-row">
            <label>Agent</label>
            <input
              type="text"
              disabled
              value="使用系统 SSH Agent（SSH_AUTH_SOCK / openssh-ssh-agent）"
              onChange={() => {}}
            />
          </div>
        )}
      </fieldset>

      <div className="checkbox-row">
        <input
          type="checkbox"
          id={`qc-save-${dialog.id}`}
          checked={save}
          onChange={(event) => {
            const checked = event.target.checked;
            setSave(checked);
            if (checked && !name.trim()) setName(defaultName());
          }}
        />
        <label htmlFor={`qc-save-${dialog.id}`}>保存会话到会话管理器</label>
      </div>

      {save && (
        <fieldset>
          <legend>保存会话</legend>
          <div className="form-row">
            <label>会话名称</label>
            <input
              type="text"
              placeholder="例如：生产 Web 服务器"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="form-row">
            <label>文件夹</label>
            <select value={folderId} onChange={(event) => setFolderId(event.target.value)}>
              <option value="">（根目录）</option>
              {folders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {folder.name}
                </option>
              ))}
            </select>
          </div>
          <div className="checkbox-row">
            <input
              type="checkbox"
              id={`qc-accept-${dialog.id}`}
              checked={acceptNewHostKey}
              onChange={(event) => setAcceptNewHostKey(event.target.checked)}
            />
            <label htmlFor={`qc-accept-${dialog.id}`}>接受并记录新的主机密钥</label>
          </div>
        </fieldset>
      )}

      {error ? (
        <div className="form-hint error-hint" role="alert">
          {error}
        </div>
      ) : null}
    </DialogShell>
  );
}
