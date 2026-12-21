import React, { useCallback, useEffect, useState } from 'react';
import { closeDialog, confirm, toast } from '../../store.js';
import DialogShell from './DialogShell.jsx';

function formatDate(value) {
  if (!value) return '';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return String(value);
  }
}

export default function KnownHostsDialog({ dialog }) {
  const [hosts, setHosts] = useState(null); // null = loading
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await fetch('/api/known-hosts');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setHosts(data && data.hosts ? data.hosts : {});
    } catch (err) {
      setHosts({});
      setError('读取主机密钥失败：' + (err && err.message ? err.message : err));
      toast('读取主机密钥失败：' + (err && err.message ? err.message : err));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const remove = async (id) => {
    const ok = await confirm({
      title: '删除主机密钥',
      message: `确定删除 ${id} 的主机密钥记录吗？\n下次连接时会重新记录服务器密钥。`,
      danger: true,
      okLabel: '删除',
    });
    if (!ok) return;
    try {
      const res = await fetch('/api/known-hosts/' + encodeURIComponent(id), { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      toast(`已删除 ${id} 的主机密钥`);
      setHosts((prev) => {
        const next = { ...(prev || {}) };
        delete next[id];
        return next;
      });
    } catch (err) {
      toast('删除主机密钥失败：' + (err && err.message ? err.message : err));
    }
  };

  const entries = hosts ? Object.entries(hosts) : [];
  const close = () => closeDialog(dialog.id, true);

  return (
    <DialogShell
      title="主机密钥管理器"
      width={560}
      onClose={close}
      closeReason={true}
      onBackdrop={close}
      footer={
        <button type="button" className="btn primary" onClick={close}>
          关闭
        </button>
      }
    >
      {hosts === null ? (
        <div className="sheet-empty">正在读取…</div>
      ) : entries.length === 0 ? (
        <div className="sheet-empty">
          暂无记录。首次连接服务器时，主机密钥会以 SHA256 指纹记录在这里。
        </div>
      ) : (
        <div className="knownhosts-scroll">
          <table className="sheet-table knownhosts-table">
            <thead>
              <tr>
                <th>主机</th>
                <th>类型</th>
                <th>指纹</th>
                <th>记录时间</th>
                <th aria-label="操作" />
              </tr>
            </thead>
            <tbody>
              {entries.map(([id, info]) => {
                const record = info || {};
                return (
                  <tr key={id}>
                    <td className="knownhosts-host" title={id}>
                      {id}
                    </td>
                    <td className="knownhosts-type">{record.keyType || ''}</td>
                    <td className="knownhosts-fingerprint">{record.fingerprint || ''}</td>
                    <td className="knownhosts-time">{formatDate(record.addedAt)}</td>
                    <td className="knownhosts-actions">
                      <button
                        type="button"
                        className="btn small ghost-danger"
                        onClick={() => remove(id)}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {error ? (
        <div className="form-hint error-hint" role="alert">
          {error}
        </div>
      ) : null}
    </DialogShell>
  );
}
