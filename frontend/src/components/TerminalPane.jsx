import React, { useEffect, useRef, useState } from 'react';
import { TerminalSession } from '../lib/terminal.js';
import {
  activatePane,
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
      /*
       * 初始化失败必须留下记录：windowsgui 模式没控制台，
       * 只弹 toast 的话关掉就找不到了。
       */
      try {
        const app = window.go && window.go.main && window.go.main.App;
        if (app && typeof app.LogFrontend === 'function') {
          app.LogFrontend({
            level: 'error',
            message: '终端初始化失败: ' + (err && err.message ? err.message : String(err)),
            stack: err && err.stack ? err.stack : '',
          }).catch(() => {});
        }
      } catch {
        /* 上报失败不影响提示 */
      }
      toast('终端初始化失败：' + (err && err.message ? err.message : err));
      return undefined;
    }

    sessionRef.current = session;
    registerTerminal(pane.id, session);
    session.connect();

    const raf = requestAnimationFrame(() => {
      // 诊断：确认 rAF 真的跑了，以及 fit 前的状态
      try {
        const app = window.go && window.go.main && window.go.main.App;
        if (app && typeof app.LogFrontend === 'function') {
          app.LogFrontend({
            level: 'info',
            message: `rAF 触发 fit，host=${host.offsetWidth}x${host.offsetHeight}`,
          }).catch(() => {});
        }
      } catch {}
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
      className={`pane${active ? ' focused' : ''}`}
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
              /*
               * 让确认弹窗居中在这个窗格里，而不是整窗中央。
               * 从哪个窗格点的关闭，就在哪个窗格上问，
               * 多窗格布局下不会让人分不清是哪一块要关。
               */
              anchor: event.currentTarget.closest('.pane'),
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
