import React, { useEffect, useMemo, useState } from 'react';
import { closeDialog, confirm as confirmDialog, toast } from '../../store.js';
import DialogShell from './DialogShell.jsx';
import Icon from '../Icon.jsx';

/*
 * 命令片段面板（Quick Commands）。
 *
 * 用法：点"执行"把命令发到当前会话，点"编辑"改内容，点"删除"移除。
 * 左边是分组列表，右边是片段详情 —— 和 SecureCRT 的
 * Command Manager 布局一致，用户不需要重新学习。
 *
 * 为什么做成对话框而不是侧边栏：
 *   MySSH 的界面刻意保持极简（只有终端 + 标签栏），
 *   常驻侧边栏会永久占掉终端宽度。片段是低频操作，
 *   需要时弹出来用完就关更合适。
 */
export default function Snippets({ dialog }) {
  const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [editing, setEditing] = useState(null);
  const [filter, setFilter] = useState('');
  const [folder, setFolder] = useState('');

  const reload = async () => {
    if (!app || typeof app.ListSnippets !== 'function') {
      setError('后端未就绪');
      setLoading(false);
      return;
    }
    try {
      const res = await app.ListSnippets();
      setItems((res && res.snippets) || []);
      setError('');
    } catch (err) {
      setError(err && err.message ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const folders = useMemo(() => {
    const set = new Set();
    for (const s of items) {
      if (s.folder) set.add(s.folder);
    }
    return Array.from(set).sort();
  }, [items]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return items.filter((s) => {
      if (folder && s.folder !== folder) return false;
      if (!q) return true;
      return (
        String(s.name || '').toLowerCase().includes(q) ||
        String(s.command || '').toLowerCase().includes(q)
      );
    });
  }, [items, filter, folder]);

  const resolve = (value) => closeDialog(dialog.id, value);

  const doSave = async () => {
    if (!editing) return;
    const name = String(editing.name || '').trim();
    const command = String(editing.command || '').trim();
    if (!name) {
      toast('片段名称不能为空');
      return;
    }
    if (!command) {
      toast('命令内容不能为空');
      return;
    }
    try {
      await app.SaveSnippet({
        id: editing.id || '',
        name,
        command,
        folder: String(editing.folder || '').trim(),
        sendEnter: editing.sendEnter !== false,
      });
      setEditing(null);
      await reload();
      toast('片段已保存');
    } catch (err) {
      toast('保存失败：' + (err && err.message ? err.message : err));
    }
  };

  const doDelete = async (s) => {
    const ok = await confirmDialog({
      title: '删除片段',
      message: `确定删除「${s.name}」吗？`,
      danger: true,
      okLabel: '删除',
    });
    if (!ok) return;
    try {
      await app.DeleteSnippet({ id: s.id });
      if (selected && selected.id === s.id) setSelected(null);
      await reload();
      toast('已删除');
    } catch (err) {
      toast('删除失败：' + (err && err.message ? err.message : err));
    }
  };

  const doRun = async (s) => {
    const paneId = dialog.props && dialog.props.paneId;
    if (!paneId) {
      toast('请先连接会话');
      return;
    }
    try {
      await app.RunSnippet({ paneId, id: s.id });
      resolve(true);
    } catch (err) {
      toast('执行失败：' + (err && err.message ? err.message : err));
    }
  };

  return (
    <DialogShell
      title="命令片段"
      width={720}
      onClose={() => resolve(false)}
      closeReason={false}
      onBackdrop={() => resolve(false)}
      footer={
        <>
          <button
            type="button"
            className="btn"
            onClick={() => setEditing({ name: '', command: '', folder, sendEnter: true })}
          >
            新建片段
          </button>
          <span style={{ flex: '1 1 auto' }} />
          <button type="button" className="btn" onClick={() => resolve(false)}>
            关闭
          </button>
        </>
      }
    >
      <div className="snippets">
        <div className="snippets-side">
          <input
            className="snippets-filter"
            type="search"
            placeholder="搜索片段…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button
            type="button"
            className={`snippets-folder${folder === '' ? ' active' : ''}`}
            onClick={() => setFolder('')}
          >
            全部（{items.length}）
          </button>
          {folders.map((f) => (
            <button
              key={f}
              type="button"
              className={`snippets-folder${folder === f ? ' active' : ''}`}
              onClick={() => setFolder(f)}
            >
              {f}
            </button>
          ))}
        </div>

        <div className="snippets-main">
          {loading && <div className="snippets-empty">加载中…</div>}
          {!loading && error && <div className="snippets-empty">{error}</div>}
          {!loading && !error && !shown.length && (
            <div className="snippets-empty">
              还没有命令片段。点左下角「新建片段」添加，比如：
              <code>systemctl status nginx</code>
            </div>
          )}
          {!loading && !error && shown.length > 0 && (
            <ul className="snippets-list">
              {shown.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    className={`snippets-item${selected && selected.id === s.id ? ' active' : ''}`}
                    onClick={() => setSelected(s)}
                    onDoubleClick={() => doRun(s)}
                    title="双击执行"
                  >
                    <span className="snippets-name">{s.name}</span>
                    <code className="snippets-cmd">{s.command}</code>
                    {s.folder && <span className="snippets-tag">{s.folder}</span>}
                  </button>
                  <div className="snippets-ops">
                    <button type="button" className="btn small" onClick={() => doRun(s)}>
                      执行
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() =>
                        setEditing({
                          id: s.id,
                          name: s.name,
                          command: s.command,
                          folder: s.folder || '',
                          sendEnter: s.sendEnter !== false,
                        })
                      }
                    >
                      编辑
                    </button>
                    <button type="button" className="btn small danger" onClick={() => doDelete(s)}>
                      <Icon name="trash" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {editing && (
          <div className="snippets-editor">
            <div className="snippets-editor-title">{editing.id ? '编辑片段' : '新建片段'}</div>
            <label>
              名称
              <input
                type="text"
                value={editing.name}
                placeholder="比如：重启 nginx"
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              />
            </label>
            <label>
              命令
              <textarea
                rows={3}
                value={editing.command}
                placeholder="sudo systemctl restart nginx"
                onChange={(e) => setEditing({ ...editing, command: e.target.value })}
              />
            </label>
            <label>
              分组（可空）
              <input
                type="text"
                value={editing.folder}
                placeholder="比如：运维 / 部署"
                onChange={(e) => setEditing({ ...editing, folder: e.target.value })}
              />
            </label>
            <label className="snippets-check">
              <input
                type="checkbox"
                checked={editing.sendEnter !== false}
                onChange={(e) => setEditing({ ...editing, sendEnter: e.target.checked })}
              />
              发送后自动回车执行
            </label>
            <div className="snippets-editor-ops">
              <button type="button" className="btn" onClick={() => setEditing(null)}>
                取消
              </button>
              <button type="button" className="btn primary" onClick={doSave}>
                保存
              </button>
            </div>
          </div>
        )}
      </div>
    </DialogShell>
  );
}
