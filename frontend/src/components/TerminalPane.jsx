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
    toggleBroadcastTarget,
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
   * 全局 TUI 配色。窗格级配色存在 session 上（改它时 setPaneScheme
   * 会直接调 applyScheme 重绘），但全局配色变化只改 settings，
   * 必须靠这个依赖把 effect 重新跑一遍。
   */
  const globalScheme = app.settings && app.settings.tuiScheme;
  /*
   * 以前这里有个每秒 setNow 的定时器，用来刷新右上角的状态时长。
   * 但它会让整个 TerminalPane 每秒重渲染一次 —— 终端窗格本身很重，
   * 有 SSH 任务在跑时白烧 CPU。现在状态只用图标表示，不需要秒级刷新，删掉。
   */

  /*
   * 切换皮肤或换全局配色时，终端配色跟着变。
   *
   * 依赖里必须带 globalScheme：只依赖 isTui 的话，
   * 用户在设置里换了配色（theme 仍是 'tui'，isTui 没变），
   * effect 不会重跑，终端还是旧颜色 —— 表现为"换了没反应"。
   */
  useEffect(() => {
    const session = sessionRef.current;
    if (session && typeof session.applyScheme === 'function') session.applyScheme();
  }, [isTui, globalScheme]);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    findOpenRef.current = findOpen;
  }, [findOpen]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    /*
     * 关键：分裂窗格时 React 树的层级会变。
     *
     * 比如左右两窗格时 root = split_A[leaf1, leaf2]；
     * 在 leaf2 下面再建一个窗格，split_A 的子节点变成
     * [leaf1, split_B[leaf2, leaf3]] —— leaf2 的层级从"直接子节点"
     * 降了一级，React 会把它当成新组件卸载再挂载，于是终端
     * dispose() 又 connect()，用户看到的就是整屏刷一遍。
     *
     * 对策：组件重新挂载时先看 store 里有没有这个 paneId 的会话。
     * 有的话只把 xterm 的 DOM 搬到新容器，连接和回滚内容全部保留。
     */
    const existing = getTerminal(pane.id);
    if (existing && !existing.disposed && existing.term && existing.term.element) {
      try {
        /*
         * 标记接管：旧组件 cleanup 里挂了个 400ms 的销毁定时器，
         * 这里取消它，否则终端会在搬完 DOM 之后被销毁。
         */
        /*
         * 用计数器而不是布尔值：分裂可能连续发生多次，
         * 每次接管都要能抵消掉对应的那次延迟销毁。
         */
        existing._adoptCount = (existing._adoptCount || 0) + 1;
        if (existing._disposeTimer) {
          clearTimeout(existing._disposeTimer);
          existing._disposeTimer = null;
        }
        host.replaceChildren(existing.term.element);
        sessionRef.current = existing;
        existing.hostEl = host;
        existing.container = host;
        /*
         * ResizeObserver 原来观察的是旧容器，换容器后必须重新绑定，
         * 否则拖动分隔条时终端不会跟着重算行列。
         */
        if (existing.ro) {
          try {
            existing.ro.disconnect();
            existing.ro.observe(host);
          } catch {
            /* ignore */
          }
        }
        // 容器尺寸变了，重新算行列
        requestAnimationFrame(() => {
          try {
            existing.fit();
          } catch {
            /* ignore */
          }
          if (activeRef.current) existing.focus();
        });
        /*
         * 这个新组件的 cleanup 也要保护会话不被销毁 ——
         * 下次再分裂时同样需要它活着。所以这里也走延迟销毁，
         * 并且先清掉 _adopted 让下一次接管能重新置位。
         */
        return () => {
          if (sessionRef.current === existing) sessionRef.current = null;
          /*
           * 记下销毁时的接管代数。400ms 后如果代数变了，
           * 说明已经有新组件接管，不要销毁。
           */
          const myGen = existing._adoptCount;
          const stillOpen = getState().tabs.some((t) => t.panes.some((p) => p.id === pane.id));
          const t2 = setTimeout(() => {
            if (existing._adoptCount !== myGen) return; // 被接管了
            if (getTerminal(pane.id) === existing) unregisterTerminal(pane.id);
            existing.dispose({ closePane: !stillOpen });
          }, 400);
          existing._disposeTimer = t2;
        };
      } catch (err) {
        // 搬 DOM 失败就退回重建，至少能用
        try {
          const app = window.go && window.go.main && window.go.main.App;
          if (app && typeof app.LogFrontend === 'function') {
            app.LogFrontend({
              level: 'warn',
              message: '复用终端失败，退回重建: ' + (err && err.message ? err.message : String(err)),
              stack: err && err.stack ? err.stack : '',
            }).catch(() => {});
          }
        } catch {
          /* ignore */
        }
      }
    }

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
      session.fit();
      if (activeRef.current) session.focus();
    });

    return () => {
      cancelAnimationFrame(raf);
      if (sessionRef.current === session) sessionRef.current = null;
      /*
       * 不要在这里立刻 dispose。
       *
       * React 分裂窗格时的执行顺序是：
       *   旧组件 cleanup() → 新组件 effect()
       * 如果在 cleanup 里直接 dispose，会话已经从 store 移除，
       * 新组件的复用分支就永远拿不到它，终端只能重建（整屏刷一遍）。
       *
       * 改成延迟销毁：先把会话留在 store 里，给新组件一个机会接管。
       * 新组件接管时会设 session._adopted = true，这里看到就取消销毁。
       * 如果 400ms 内没人接管（真的是关窗格/切标签页），再真正销毁。
       */
      const paneStillOpen = getState().tabs.some((t) => t.panes.some((p) => p.id === pane.id));
      const myGen = session._adoptCount || 0;
      const timer = setTimeout(() => {
        if ((session._adoptCount || 0) !== myGen) return; // 已被新组件接管
        if (getTerminal(pane.id) === session) unregisterTerminal(pane.id);
        session.dispose({ closePane: !paneStillOpen });
      }, 400);
      session._disposeTimer = timer;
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
  // 这个窗格是否在命令广播目标里（store 用 Set 存，O(1) 查询）
  const isBroadcast = app.broadcastTargets ? app.broadcastTargets.has(pane.id) : false;
  const hostLabel = sessionInfo.username
    ? `${sessionInfo.username}@${sessionInfo.host}`
    : String(pane.name || '').replace(/\s+—.*$/, '');
  return (
    <div
      className={`pane${active ? ' focused' : ''}${isBroadcast ? ' broadcasting' : ''}`}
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
          {/*
           * 命令广播开关：开启后这个窗格的输入会同步发到其它被选中的窗格。
           * 只在多窗格时显示 —— 单窗格没有"广播"的意义，按钮只会占地方。
           */}
          {tab.panes.length > 1 && (
            <button
              type="button"
              className={`pane-action broadcast${isBroadcast ? ' on' : ''}`}
              data-pane-action="broadcast"
              title={isBroadcast ? '已开启命令广播（点击关闭）' : '命令广播：输入同步到其它窗格'}
              aria-label="命令广播"
              aria-pressed={isBroadcast}
              onClick={(event) => {
                event.stopPropagation();
                const on = toggleBroadcastTarget(pane.id);
                toast(on ? '已加入命令广播' : '已退出命令广播');
              }}
            >
              <Icon name="sync" />
            </button>
          )}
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
                ? `"${hostLabel}" 正在使用中，关闭会断开这个 SSH 会话。\n确定关闭吗？`
                : `确定关闭窗格 "${hostLabel}" 吗？`,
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
         * 桌面版 rz 由 Go 后端弹原生「选择文件」对话框，底部提示条就是多余的。
         *
         * 之前这里判断的是 window.__mysshFiles（Electron 的 preload 桥），
         * Wails 里没有这个对象，条件永远 false —— 于是系统文件框和
         * ZMODEM 面板同时弹出来，两个框叠在一起很碍事。
         *
         * 现在判断 Wails 的 window.go：只要有后端就说明能弹原生对话框，
         * 等文件期间不显示底部面板。真的开始传输（有 progress）时才显示，
         * 那时是给进度用的，不是让用户再选一次文件。
         */
        const nativePick =
          typeof window !== 'undefined' &&
          window.go &&
          window.go.main &&
          window.go.main.App &&
          typeof window.go.main.App.PickFiles === 'function';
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
