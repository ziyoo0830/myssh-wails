import React, { useEffect, useRef, useState } from 'react';
import { TerminalSession } from '../lib/terminal.js';
import {
  activatePane,
  clearAgentNotice,
  closePane,
  confirm as confirmDialog,
  getState,
  getTerminal,
  registerTerminal,
  showContextMenu,
  splitPane,
  toast,
  unregisterTerminal,
  useApp,
  updatePane,
} from '../store.js';
import Icon from './Icon.jsx';
import { paneOrder } from '../store.js';
import FindBar from './FindBar.jsx';
import ZmodemDialog from './ZmodemDialog.jsx';
import { lazyDialog } from './LazyDialog.jsx';

/*
 * SFTP 面板懒加载。
 *
 * 它依赖 lib/sftp.js（约 9KB）和一堆文件操作逻辑，
 * 但用户绝大多数时候不打开 SFTP。切成独立 chunk 后，
 * 启动时不用解析这部分代码，打开时才加载。
 */
const SftpPanel = lazyDialog(() => import('./SftpPanel.jsx'));
import { STATE_LABEL } from '../lib/agent-detect.js';
import { openSftp } from '../lib/sftp.js';

/** 每个代理状态对应的图标，显示在窗格关闭按钮前面。 */
const AGENT_ICON = {
  idle: 'monitor',
  working: 'bolt',
  blocked: 'warning',
  done: 'check',
  unknown: 'info',
};

/** TUI 下右上角用英文单词，和终端/tmux 一致 */
import { runAction } from '../lib/menu-actions.js';

/** 桌面版可以开一个本地控制台窗口；浏览器里给出提示。 */
function openShell(kind) {
  const api = typeof window !== 'undefined' ? window.__mysshShell : null;
  if (api && api.active && typeof api.open === 'function') {
    Promise.resolve(api.open(kind)).catch(() => {});
    return;
  }
  toast('只有桌面版能打开本地窗口');
}

export default function TerminalPane({ tab, pane, active }) {
  const app = useApp();
  const notice = app.agentNotices ? app.agentNotices[pane.id] : null;
  const hostRef = useRef(null);
  const sessionRef = useRef(null);
  const activeRef = useRef(active);
  const findOpenRef = useRef(false);
  const [findOpen, setFindOpen] = useState(false);
  const isTui = Boolean(app.settings && app.settings.theme === 'tui');
  /*
   * 以前这里有个每秒 setNow 的定时器，用来刷新右上角的状态时长。
   * 但它会让整个 TerminalPane 每秒重渲染一次 —— 终端窗格本身很重，
   * 有 SSH 任务在跑时白烧 CPU。现在状态只用图标表示，不需要秒级刷新，删掉。
   */

  /* 切换皮肤时终端配色跟着变（TUI = 绿字黑底） */
  useEffect(() => {
    const session = sessionRef.current;
    if (session && typeof session.applyScheme === 'function') session.applyScheme();
  }, [isTui]);

  /* 提示条 25 秒后自动消失，避免一直挡着终端 */
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => clearAgentNotice(pane.id), 25000);
    return () => clearTimeout(timer);
  }, [notice, pane.id]);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    findOpenRef.current = findOpen;
  }, [findOpen]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    let session;
    try {
      session = new TerminalSession(pane, host, {
        updateTab: updatePane,
        toast,
        confirm: confirmDialog,
        isActive: () => activeRef.current,
        onFindChange: (open) => setFindOpen(open),
      });

      // Alt+数字 由 xterm 拦截后回调到这里：切到第 N 个窗格
      session.onAltDigit = (n) => {
        const target = paneOrder(tab)[n - 1];
        if (target && target !== tab.activePaneId) activatePane(tab.id, target);
      };
    } catch (err) {
      toast('终端初始化失败：' + (err && err.message ? err.message : err));
      return undefined;
    }

    sessionRef.current = session;
    registerTerminal(pane.id, session);
    session.connect();

    const raf = requestAnimationFrame(() => {
      session.fit();
      if (activeRef.current) session.focus();
    });

    return () => {
      cancelAnimationFrame(raf);
      if (sessionRef.current === session) sessionRef.current = null;
      if (getTerminal(pane.id) === session) unregisterTerminal(pane.id);
      const paneStillOpen = getState().tabs.some((t) => t.panes.some((p) => p.id === pane.id));
      session.dispose({ closePane: !paneStillOpen });
    };
    // The session is bound to the pane id for its whole lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.id]);

  useEffect(() => {
    if (!active) return undefined;
    const session = sessionRef.current;
    if (!session) return undefined;
    const raf = requestAnimationFrame(() => {
      session.fit();
      if (!findOpenRef.current) session.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [active]);

  useEffect(() => {
    const onResize = () => {
      const session = sessionRef.current;
      if (session) session.fit();
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const zmodem = pane.zmodem;
  const [zmodemProgress, setZmodemProgress] = useState(null);
  useEffect(() => {
    const session = sessionRef.current;
    if (!session || typeof session.onZmodemProgress !== 'function') return undefined;
    return session.onZmodemProgress(setZmodemProgress);
  }, [pane.id]);
  const zmodemActive = Boolean(zmodem && zmodem.active);
  /* 命令是否在跑：终端有输出就点亮，安静下来自动熄灭 */
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const session = sessionRef.current;
    if (!session || typeof session.onBusy !== 'function') return undefined;
    return session.onBusy(setBusy);
  }, [pane.id]);
  useEffect(() => {
    if (!zmodemActive) setZmodemProgress(null);
  }, [zmodemActive]);
  const sessionInfo = tab.session || {};
  const paneIdx = paneOrder(tab).indexOf(pane.id) + 1;
  const hostLabel = sessionInfo.username
    ? `${sessionInfo.username}@${sessionInfo.host}`
    : String(pane.name || '').replace(/\s+—.*$/, '');
  return (
    <div
      className={`pane${active ? ' focused' : ''}${pane.sftp && pane.sftp.open ? ' sftp-open' : ''}`}
      data-pane-id={pane.id}
      onMouseDown={() => {
        if (tab.activePaneId !== pane.id || getState().activeTabId !== tab.id) {
          activatePane(tab.id, pane.id);
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        showContextMenu(
          [
            { label: '新建窗格', icon: 'chevronLeft', action: () => splitPane(pane.id, 'row', { empty: true, before: true }) },
            { label: '新建窗格', icon: 'chevronRight', action: () => splitPane(pane.id, 'row', { empty: true }) },
            { label: '新建窗格', icon: 'chevronUp', action: () => splitPane(pane.id, 'column', { empty: true, before: true }) },
            { label: '新建窗格', icon: 'chevronDown', action: () => splitPane(pane.id, 'column', { empty: true }) },
            { sep: true },
            { label: '复制窗格', icon: 'chevronLeft', action: () => splitPane(pane.id, 'row', { before: true }) },
            { label: '复制窗格', icon: 'chevronRight', action: () => splitPane(pane.id, 'row') },
            { label: '复制窗格', icon: 'chevronUp', action: () => splitPane(pane.id, 'column', { before: true }) },
            { label: '复制窗格', icon: 'chevronDown', action: () => splitPane(pane.id, 'column') },
            { sep: true },
            // 传 pane：在哪个窗格上右键，就打开哪个窗格的 SFTP（不是"当前活动窗格"）
            { label: 'SFTP窗口', icon: 'sftp', action: () => openSftp(pane) },
            { label: '复制', icon: 'copy', action: () => sessionRef.current && sessionRef.current.copySelection() },
            { label: '复制上下文', icon: 'fileText', action: () => sessionRef.current && sessionRef.current.copyContext() },
            { label: '粘贴', icon: 'paste', action: () => sessionRef.current && sessionRef.current.pasteClipboard() },
            // 把选中的内容直接复制并粘贴（一步完成）
            { label: '复制粘贴', icon: 'copy', action: () => sessionRef.current && sessionRef.current.copyAndPaste() },
            { sep: true },
            { label: '关闭窗格', icon: 'close', action: () => closePane(pane.id) },
          ],
          event.clientX,
          event.clientY
        );
      }}
    >
      <div className="term-host" ref={hostRef} />
      {notice && (
        <div className={`pane-notice ${notice.kind || 'finished'}`} role="status">
          <Icon
            name={notice.kind === 'errored' ? 'close' : notice.kind === 'blocked' ? 'warning' : 'check'}
          />
          <div className="pane-notice-body">
            <div className="pane-notice-text">{notice.text}</div>
            {notice.detail ? <div className="pane-notice-detail">{notice.detail}</div> : null}
          </div>
          <button
            type="button"
            className="pane-notice-close"
            aria-label="关闭提示"
            onClick={(event) => {
              event.stopPropagation();
              clearAgentNotice(pane.id);
            }}
          >
            ×
          </button>
        </div>
      )}
      {/* SFTP 面板挂在这个窗格上，大小和位置跟随窗格 */}
      {/*
       * 只在打开时才渲染 —— 这样懒加载才真的有意义。
       * 之前是"总渲染、未打开时 hidden"，那样模块仍会被加载解析。
       */}
      {pane.sftp && pane.sftp.open ? <SftpPanel pane={pane} /> : null}
      <div
        className="pane-actions"
        role="toolbar"
        aria-orientation="horizontal"
        aria-label="窗格操作"
        onMouseDown={(event) => event.stopPropagation()}
      >
        {/* 显示这个窗格连的是哪台机器，分屏后靠它区分 */}
        {tab.panes.length > 1 && paneIdx > 0 && (
          <span className="pane-idx" title={`Alt+${paneIdx} 切到这个窗格`}>{`⌥${paneIdx}`}</span>
        )}
        <span className="pane-host" title={hostLabel}>
          {hostLabel}
        </span>
        {pane.session && pane.status === 'connected' && (() => {
          const agentState = pane.agent && pane.agent.state;
          const state = agentState && agentState !== 'idle' ? agentState : busy ? 'working' : 'idle';
          const who = pane.agent && pane.agent.label ? `${pane.agent.label}：` : '';
          const text = STATE_LABEL[state] || state;
          return (
            <>
              <span className={`pane-agent ${state}`} title={who + text} aria-label={text}>
                <Icon name={AGENT_ICON[state] || 'info'} />
              </span>
              {/*
               * 不再写 working/done 这类文字：状态一在两个值之间跳，
               * 文字宽度不同会让整行抖动，看着刺眼。图标本身就能表达状态。
               * 时长也只在图标上通过 title 提示，不占版面。
               */}
            </>
          );
        })()}
        <span className="pane-action-sep" aria-hidden="true" />
        <button
          type="button"
          className="pane-action close"
          data-pane-action="close"
          title="关闭窗格"
          aria-label="关闭窗格"
          onClick={async (event) => {
            event.stopPropagation();
            // 关窗格会断开这台机器的 SSH 会话，先确认一下
            const live = pane.status === 'connected' || pane.status === 'connecting';
            const ok = await confirmDialog({
              title: '关闭窗格',
              message: live
                ? `“${hostLabel}” 正在使用中，关闭会断开这个 SSH 会话。\n确定关闭吗？`
                : `确定关闭窗格 “${hostLabel}” 吗？`,
              danger: true,
              okLabel: '关闭',
            });
            if (ok) closePane(pane.id);
          }}
        >
          <Icon name="close" />
        </button>
      </div>
      {findOpen && (
        <FindBar
          session={sessionRef.current}
          onClose={() => {
            const session = sessionRef.current;
            if (session) session.toggleFind(false);
            else setFindOpen(false);
          }}
        />
      )}
      {(() => {
        if (!zmodem || !zmodem.active) return null;
        /*
         * 桌面版 rz 由主进程弹原生「选择文件」对话框，底部提示条就是多余的；
         * 只有真的开始传输（有进度）或浏览器里没有原生对话框时才显示。
         */
        const nativePick = typeof window !== 'undefined' && window.__mysshFiles && window.__mysshFiles.active;
        const progress = zmodemProgress || zmodem.progress;
        const waitingForPick = Boolean(zmodem.upload) && !progress;
        if (nativePick && waitingForPick) return null;
        return (
          <ZmodemDialog
            zmodem={zmodem}
            progress={zmodemProgress}
            onFiles={(files) => {
              const session = sessionRef.current;
              if (session) session.sendZmodemFiles(files);
            }}
            onCancel={() => {
              const session = sessionRef.current;
              if (session) session.cancelZmodem();
            }}
          />
        );
      })()}
    </div>
  );
}
