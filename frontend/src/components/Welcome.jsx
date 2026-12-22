import React from 'react';
import { confirm, deleteSession, openDialog, openSession, quitApp, toast, useApp } from '../store.js';
import Icon from './Icon.jsx';

/** 首页只放最常用的几条，一条一行。 */
const TIPS = [
  [['Ctrl', 'N'], '新建会话'],
  [['Alt', 'Q'], '快速连接'],
  [['Ctrl', 'V'], '粘贴'],
  [['Alt', '1-9'], '切换窗格'],
  [['Ctrl', 'Tab'], '切换标签页'],
  [['Ctrl', 'Shift', 'D'], '左右分屏'],
  [['Ctrl', 'F'], '查找'],
  [['Ctrl', '滚轮'], '调整字号'],
  [['F11'], '全屏'],
];

/**
 * onPick 存在 = 渲染在空白窗格里：此时「退出」只关掉这个窗格；
 * 否则是软件首页，「退出」关闭整个程序。
 */
export default function Welcome({ onPick, onExit }) {
  const s = useApp();
  const sessions = (s.data && s.data.sessions) || [];
  const shown = sessions;
  return (
    <div id="welcome">
      <div className="welcome-card">
        <div className="welcome-logo">
          <Icon name="app" />
        </div>
        <h1>MySSH</h1>
        <div className="welcome-actions">
          <button className="btn primary" onClick={() => openDialog('quick-connect')}>
            快速连接…
          </button>
          <button className="btn" onClick={() => openDialog('properties', { session: null })}>
            新建会话…
          </button>
          {/*
           * 只有软件首页（没有任何标签页时）才显示「退出」。
           * 窗格里的欢迎页（onPick 存在）不显示 —— 否则用户关掉最后一个窗格后
           * 看到这个按钮，一点就把整个程序关了。
           */}
          {!onPick ? (
            <button className="btn" onClick={onExit || quitApp}>
              退出
            </button>
          ) : null}
        </div>
        {/* 打开软件就能直接点已保存的会话，不用先去左侧找 */}
        <div className="welcome-sessions">
          <div className="welcome-tips-title">已保存的会话</div>
          {shown.length ? (
            <>
              <ul className="welcome-session-list">
                {shown.map((session) => (
                  <li key={session.id} className="welcome-session-row">
                    <button
                      type="button"
                      className="welcome-session"
                      title={`${session.username}@${session.host}:${session.port}`}
                      onClick={() => (onPick ? onPick(session) : openSession(session))}
                    >
                      <span className="ws-icon">
                        <Icon name="monitor" />
                      </span>
                      <span className="ws-name">{session.name}</span>
                      {!String(session.name || '').includes(session.host) && (
                        <span className="ws-host">{`${session.host}:${session.port}`}</span>
                      )}
                    </button>
                    {/*
                     * 删除按钮：放在行右侧，只有鼠标悬停在这一行时才显眼。
                     * 用 <button> 而不是 <a>，避免被当成链接拖拽；
                     * stopPropagation 防止误触到外层的会话打开。
                     */}
                    <button
                      type="button"
                      className="welcome-session-del"
                      title="删除这个会话"
                      aria-label={`删除会话 ${session.name}`}
                      onClick={async (event) => {
                        event.stopPropagation();
                        event.preventDefault();
                        const ok = await confirm({
                          title: '删除会话',
                          message: `确定删除「${session.name}」吗？\n删除后无法恢复。`,
                          danger: true,
                          okLabel: '删除',
                        });
                        if (!ok) return;
                        try {
                          await deleteSession(session.id);
                          toast(`已删除会话「${session.name}」`);
                        } catch (err) {
                          toast('删除失败：' + (err && err.message ? err.message : err));
                        }
                      }}
                    >
                      <Icon name="close" />
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <div className="welcome-session-empty">还没有保存的会话，点上面的「新建会话…」添加。</div>
          )}
        </div>
        <div className="welcome-tips">
          <div className="welcome-tips-title">常用快捷键</div>
          <ul className="welcome-tips-list">
            {TIPS.map(([keys, label]) => (
              <li key={label}>
                <span className="tip-keys">
                  {keys.map((key, index) => (
                    <React.Fragment key={key}>
                      {index > 0 && <span className="tip-plus">+</span>}
                      <kbd>{key}</kbd>
                    </React.Fragment>
                  ))}
                </span>
                <span className="tip-label">{label}</span>
              </li>
            ))}
          </ul>
          <button type="button" className="welcome-more" onClick={() => openDialog('shortcuts')}>
            全部快捷键…
          </button>
        </div>
      </div>
    </div>
  );
}
