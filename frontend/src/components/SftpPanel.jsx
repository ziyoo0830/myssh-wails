import React, { useEffect, useRef, useState } from 'react';
import { useApp, getState, setState } from '../store.js';
import {
  closeSftp,
  refreshSftp,
  dirname,
  joinPath,
  downloadEntry,
  uploadFile,
  mkdirEntry,
  renameEntry,
  deleteEntry,
  entryMenu,
  formatSize,
} from '../lib/sftp.js';
import Icon from './Icon.jsx';
import '../dialogs.css';

export default function SftpPanel({ pane: paneProp }) {
  const s = useApp();
  const sftp = (paneProp && paneProp.sftp) || {
    open: false,
    path: '.',
    entries: [],
    selected: null,
    status: '未连接',
    loading: false,
  };
  const tab = s.tabs.find((t) => t.id === s.activeTabId);
  const pane = paneProp || (tab ? tab.panes.find((p) => p.id === tab.activePaneId) || tab.panes[0] : null);
  const [pathInput, setPathInput] = useState(sftp.path);
  const fileRef = useRef(null);

  // 只改这个窗格自己的 SFTP 状态
  const setPaneSftp = (target, patch) => {
    if (!target) return;
    target.sftp = { ...(target.sftp || sftp), ...patch };
    setState({ tabs: [...getState().tabs] });
  };

  useEffect(() => {
    setPathInput(sftp.path);
  }, [sftp.path]);

  if (!sftp.open) return <aside id="sftpPanel" hidden />;

  return (
    <aside id="sftpPanel">
      <div className="sftp-head">
        <div className="sftp-head-text">
          <span className="sftp-title">SFTP</span>
        </div>
        <button
          className="icon-btn sftp-close"
          title="关闭 SFTP 面板"
          aria-label="关闭 SFTP 面板"
          onClick={() => setPaneSftp(pane, { open: false })}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="sftp-path">
        <button
          className="icon-btn"
          title="上级目录"
          aria-label="上级目录"
          onClick={() => refreshSftp(dirname(sftp.path))}
        >
          <Icon name="up" />
        </button>
        <input
          id="sftpPath"
          value={pathInput}
          spellCheck={false}
          aria-label="远程路径"
          placeholder="/home/user"
          onChange={(e) => setPathInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') refreshSftp(e.target.value.trim() || '.');
          }}
        />
        <button
          className="icon-btn"
          title="转到目录"
          aria-label="转到目录"
          onClick={() => refreshSftp(pathInput.trim() || '.')}
        >
          <Icon name="go" />
        </button>
      </div>
      <div className="sftp-toolbar" role="toolbar" aria-label="SFTP 操作">
        <div className="sftp-segment">
          <button className="tb-btn" title="刷新" aria-label="刷新" onClick={() => refreshSftp()}>
            <Icon name="refresh" />
          </button>
          <button className="tb-btn" title="新建目录" aria-label="新建目录" onClick={mkdirEntry}>
            <Icon name="newFolder" />
          </button>
          <button
            className="tb-btn"
            title="上传文件"
            aria-label="上传文件"
            onClick={() => fileRef.current && fileRef.current.click()}
          >
            <Icon name="upload" />
          </button>
          <button
            className="tb-btn"
            title="下载选中文件"
            aria-label="下载选中文件"
            onClick={() => {
              const entry = sftp.entries.find((x) => x.name === sftp.selected);
              if (!entry) return;
              downloadEntry(entry);
            }}
          >
            <Icon name="download" />
          </button>
          <button
            className="tb-btn"
            title="重命名选中项"
            aria-label="重命名选中项"
            onClick={() => {
              const entry = sftp.entries.find((x) => x.name === sftp.selected);
              if (entry) renameEntry(entry);
            }}
          >
            <Icon name="edit" />
          </button>
          <button
            className="tb-btn"
            title="删除选中项"
            aria-label="删除选中项"
            onClick={() => {
              const entry = sftp.entries.find((x) => x.name === sftp.selected);
              if (entry) deleteEntry(entry);
            }}
          >
            <Icon name="trash" />
          </button>
        </div>
      </div>
      <div className="sftp-list" id="sftpList">
        {!sftp.entries.length && <div className="tree-empty sftp-empty">目录为空或尚未连接</div>}
        {sftp.entries.map((entry) => (
          <div
            key={entry.name}
            className={`sftp-row ${entry.type === 'd' ? 'dir' : 'file'}${sftp.selected === entry.name ? ' selected' : ''}`}
            title={entry.name}
            onClick={() => {
      setPaneSftp(pane, { selected: entry.name });
            }}
            onDoubleClick={() => {
              if (entry.type === 'd') refreshSftp(joinPath(sftp.path, entry.name));
              else downloadEntry(entry);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
      setPaneSftp(pane, { selected: entry.name });
              entryMenu(entry, e.clientX, e.clientY);
            }}
          >
            <span className="sf-icon">
              <Icon name={entry.type === 'd' ? 'folder' : 'fileText'} />
            </span>
            <span className="sf-name">{entry.name}</span>
            <span className="sf-size">{entry.type === 'd' ? '<DIR>' : formatSize(entry.size)}</span>
            <span className="sf-time">{entry.mtime ? new Date(entry.mtime).toLocaleDateString('zh-CN') : ''}</span>
          </div>
        ))}
      </div>
      <div className="sftp-status" id="sftpStatus">
        {sftp.status}
      </div>
      <input
        type="file"
        ref={fileRef}
        hidden
        onChange={(e) => {
          const file = e.target.files && e.target.files[0];
          if (file) uploadFile(file);
          e.target.value = '';
        }}
      />
    </aside>
  );
}
