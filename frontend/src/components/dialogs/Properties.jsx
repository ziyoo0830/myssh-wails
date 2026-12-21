import React, { useState } from 'react';
import {
  useApp,
  closeDialog,
  saveSession,
  openSession,
  defaultSession,
  toast,
} from '../../store.js';
import { COLOR_SCHEMES, schemeOptions, FONTS, TERM_TYPES } from '../../lib/themes.js';
import DialogShell from './DialogShell.jsx';
import { AUTH_METHODS } from './QuickConnect.jsx';

function initialForm(session, folderId) {
  const base = defaultSession();
  const s = session || {};
  const auth = s.auth || {};
  const logging = s.logging || {};
  return {
    name: s.name || '',
    host: s.host || '',
    port: String(s.port || base.port),
    folderId: s.folderId || folderId || '',
    username: s.username || '',
    method: auth.method || 'password',
    password: auth.password || '',
    keyPath: auth.keyPath || '',
    passphrase: auth.passphrase || '',
    acceptNewHostKey: s.acceptNewHostKey !== undefined ? !!s.acceptNewHostKey : true,
    term: s.term || base.term,
    scrollback: String(s.scrollback || base.scrollback),
    fontFamily: s.fontFamily || base.fontFamily,
    fontSize: String(s.fontSize || base.fontSize),
    colorScheme: s.colorScheme || base.colorScheme,
    loggingEnabled: !!logging.enabled,
  };
}

/**
 * 新建 / 会话属性：一页表单，不再分 5 个页签。
 * 连接、登录、终端、外观、日志按小节从上到下排，长了下拉滚动。
 */
export default function PropertiesDialog({ dialog }) {
  const app = useApp();
  const props = dialog.props || {};
  const session = props.session || null;
  const folders = (app.data && app.data.folders) || [];
  const [form, setForm] = useState(() => initialForm(session, props.folderId));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const isNew = !session;
  const schemeOpts = schemeOptions();
  const patch = (p) => setForm((prev) => ({ ...prev, ...p }));

  const collect = () => {
    const base = defaultSession();
    return {
      id: session ? session.id : undefined,
      name: form.name.trim() || (session && session.name) || '未命名会话',
      host: form.host.trim(),
      port: Number(form.port) || 22,
      folderId: form.folderId || null,
      username: form.username.trim(),
      auth: {
        method: form.method,
        password: form.password,
        keyPath: form.keyPath.trim(),
        passphrase: form.passphrase,
      },
      term: form.term || base.term,
      fontSize: Number(form.fontSize) || base.fontSize,
      fontFamily: form.fontFamily || base.fontFamily,
      colorScheme: form.colorScheme || base.colorScheme,
      scrollback: Number(form.scrollback) || base.scrollback,
      logging: { enabled: !!form.loggingEnabled },
      acceptNewHostKey: !!form.acceptNewHostKey,
    };
  };

  const validate = (cfg) => {
    if (!cfg.host) return '请填写主机名';
    if (!cfg.username) return '请填写用户名';
    if (cfg.port < 1 || cfg.port > 65535) return '端口必须在 1 - 65535 之间';
    return '';
  };

  const submit = async (connect) => {
    if (busy) return;
    setError('');
    const cfg = collect();
    const problem = validate(cfg);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    try {
      const saved = (await saveSession(cfg, session ? session.id : undefined)) || cfg;
      closeDialog(dialog.id, true);
      if (connect) openSession(saved);
    } catch (err) {
      setBusy(false);
      setError('保存失败：' + (err && err.message ? err.message : err));
      toast('保存失败：' + (err && err.message ? err.message : err));
    }
  };

  const close = () => closeDialog(dialog.id, false);
  const title = isNew ? '新建会话' : `会话属性 — ${(session && (session.name || session.host)) || ''}`;

  const authPasswordVisible =
    form.method === 'password' || form.method === 'keyboard-interactive' || form.method === 'auto';
  const authKeyVisible = form.method === 'publickey' || form.method === 'auto';
  const authAgentVisible = form.method === 'agent' || form.method === 'auto';

  return (
    <DialogShell
      title={title}
      width={560}
      onClose={close}
      closeReason={false}
      onSubmit={() => submit(false)}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={() => submit(true)}>
            连接
          </button>
          <button type="button" className="btn" onClick={close}>
            取消
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            确定
          </button>
        </>
      }
    >
      <div className="dlg-page sheet-page" data-page="single">
        <div className="form-section">连接</div>
        <div className="form-row">
          <label>会话名称</label>
          <input
            type="text"
            autoFocus
            placeholder="会话名称"
            value={form.name}
            onChange={(event) => patch({ name: event.target.value })}
          />
        </div>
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
            placeholder="192.168.1.10"
            value={form.host}
            onChange={(event) => patch({ host: event.target.value })}
          />
        </div>
        <div className="form-row">
          <label>端口</label>
          <input
            type="number"
            min={1}
            max={65535}
            value={form.port}
            onChange={(event) => patch({ port: event.target.value })}
          />
        </div>
        <div className="form-row">
          <label>文件夹</label>
          <select value={form.folderId} onChange={(event) => patch({ folderId: event.target.value })}>
            <option value="">（根目录）</option>
            {folders.map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.name}
              </option>
            ))}
          </select>
        </div>

        <div className="form-section">登录</div>
        <div className="form-row">
          <label>用户名</label>
          <input
            type="text"
            spellCheck={false}
            placeholder="root"
            value={form.username}
            onChange={(event) => patch({ username: event.target.value })}
          />
        </div>
        <div className="form-row">
          <label>认证方式</label>
          <select value={form.method} onChange={(event) => patch({ method: event.target.value })}>
            {AUTH_METHODS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        {authPasswordVisible && (
          <div className="form-row">
            <label>密码</label>
            <input
              type="password"
              autoComplete="new-password"
              placeholder="连接时输入"
              value={form.password}
              onChange={(event) => patch({ password: event.target.value })}
            />
          </div>
        )}
        {authKeyVisible && (
          <>
            <div className="form-row">
              <label>私钥文件</label>
              <input
                type="text"
                spellCheck={false}
                placeholder="C:\\Users\\me\\.ssh\\id_ed25519"
                value={form.keyPath}
                onChange={(event) => patch({ keyPath: event.target.value })}
              />
            </div>
            <div className="form-row">
              <label>私钥口令</label>
              <input
                type="password"
                autoComplete="new-password"
                value={form.passphrase}
                onChange={(event) => patch({ passphrase: event.target.value })}
              />
            </div>
          </>
        )}
        {authAgentVisible && (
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
        <div className="checkbox-row">
          <input
            type="checkbox"
            id={`ps-accept-${dialog.id}`}
            checked={form.acceptNewHostKey}
            onChange={(event) => patch({ acceptNewHostKey: event.target.checked })}
          />
          <label htmlFor={`ps-accept-${dialog.id}`}>接受并记录新的主机密钥</label>
        </div>

        <div className="form-section">终端</div>
        <div className="form-row">
          <label>终端类型</label>
          <select value={form.term} onChange={(event) => patch({ term: event.target.value })}>
            {TERM_TYPES.map((term) => (
              <option key={term} value={term}>
                {term}
              </option>
            ))}
          </select>
        </div>
        <div className="form-row">
          <label>回滚行数</label>
          <input
            type="number"
            min={100}
            max={200000}
            value={form.scrollback}
            onChange={(event) => patch({ scrollback: event.target.value })}
          />
        </div>
        <div className="form-row">
          <label>字体</label>
          <select value={form.fontFamily} onChange={(event) => patch({ fontFamily: event.target.value })}>
            {FONTS.map((font) => (
              <option key={font} value={font}>
                {font}
              </option>
            ))}
          </select>
        </div>
        <div className="form-row">
          <label>字号</label>
          <input
            type="number"
            min={8}
            max={40}
            value={form.fontSize}
            onChange={(event) => patch({ fontSize: event.target.value })}
          />
        </div>

        <div className="form-section">外观</div>
        <div className="form-row">
          <label>颜色方案</label>
          <select value={form.colorScheme} onChange={(event) => patch({ colorScheme: event.target.value })}>
            {schemeOpts.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="form-hint form-hint-indent">颜色方案会立即应用到当前标签页的终端。</div>
        <div className="scheme-current">
          当前颜色方案：{(COLOR_SCHEMES[form.colorScheme] || COLOR_SCHEMES.traditional).label}
        </div>

        <div className="form-section">日志</div>
        <div className="checkbox-row">
          <input
            type="checkbox"
            id={`ps-log-${dialog.id}`}
            checked={form.loggingEnabled}
            onChange={(event) => patch({ loggingEnabled: event.target.checked })}
          />
          <label htmlFor={`ps-log-${dialog.id}`}>连接时自动开始记录会话日志</label>
        </div>
        <div className="form-hint">日志保存在应用目录的 data/logs 下，文件名为“主机_端口_时间.log”。</div>

        {error ? (
          <div className="form-hint error-hint" role="alert">
            {error}
          </div>
        ) : null}
      </div>
    </DialogShell>
  );
}
