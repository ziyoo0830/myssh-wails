import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Icon from '../Icon.jsx';
import { getTerminal, termScheme } from '../../store.js';

/*
 * Shared dialog chrome (overlay + title + body + footer).
 *
 * Keyboard/backdrop behaviour:
 *  - Escape closes the topmost dialog with the caller-provided reason.
 *  - Only the topmost dialog reacts to Escape / backdrop clicks, so a confirm
 *    raised from inside another dialog behaves (the outer one is not closed).
 *  - Clicking the backdrop closes only when `onBackdrop` is supplied; form
 *    dialogs do not pass it and therefore ignore backdrop clicks.
 *  - When `onSubmit` is supplied the dialog body lives in a <form>, so Enter
 *    in a single-line input submits it.
 *  - With `resizable` the title bar gets 最小化 / 最大化 buttons so a dense
 *    panel can be collapsed to its title or blown up to fill the window.
 */
const depthStack = [];

export default function DialogShell({
  title,
  width = 540,
  onClose,
  closeReason,
  onBackdrop,
  onSubmit,
  footer,
  children,
  resizable = false,
  /*
   * anchor 指定对话框的定位基准：一个 DOM 元素（通常是窗格）。
   * 传了就把遮罩限制在那个元素的矩形范围内，弹窗居中显示在里面；
   * 不传则沿用原来的整窗居中行为。
   */
  anchor = null,
}) {
  const depth = useRef(0);
  /* 'normal' | 'min'（只留标题栏）| 'max'（铺满窗口） */
  const [mode, setMode] = useState('normal');

  // The close callback may be recreated on every render; keep the latest one
  // reachable from the stable document-level listener.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const reasonRef = useRef(closeReason);
  reasonRef.current = closeReason;
  const backdropRef = useRef(onBackdrop);
  backdropRef.current = onBackdrop;

  /*
   * 如果指定了 anchor，把遮罩的矩形限制在该元素上，让弹窗居中在窗格里。
   *
   * 用 useLayoutEffect 而不是 useState+useEffect：要在浏览器绘制前
   * 就把位置算好，否则会先闪一下整窗居中再跳到窗格。
   */
  const [anchorRect, setAnchorRect] = useState(null);
  useLayoutEffect(() => {
    if (!anchor) {
      setAnchorRect(null);
      return undefined;
    }
    const measure = () => {
      const el = typeof anchor === 'function' ? anchor() : anchor;
      if (!el || typeof el.getBoundingClientRect !== 'function') {
        setAnchorRect(null);
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) {
        setAnchorRect(null);
        return;
      }
      setAnchorRect({ top: r.top, left: r.left, width: r.width, height: r.height });
    };
    measure();

    // 窗口缩放 / 窗格拖动分隔条时重新测量
    window.addEventListener('resize', measure);
    const el = typeof anchor === 'function' ? anchor() : anchor;
    let ro = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      try {
        ro.observe(el);
      } catch {
        /* ignore */
      }
    }
    return () => {
      window.removeEventListener('resize', measure);
      if (ro) ro.disconnect();
    };
  }, [anchor]);

  /*
   * 弹窗配色跟随当前窗格的 Alt+T 配色。
   *
   * data-tui-scheme 全局只有一个，而窗格配色是每窗格独立的 ——
   * 用户在窗格里按 Alt+T 改成琥珀色，弹窗却还是全局的绿色，
   * 看起来像两套主题。弹窗打开期间临时把根属性换成窗格配色，
   * 关闭时恢复成全局设置里的值。
   */
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const root = document.documentElement;
    /*
     * 只在 tui 皮肤下才动：data-tui-scheme 的 CSS 选择器都挂在
     * html[data-theme='tui'] 上，其它皮肤改了属性也没有效果，
     * 反而会在弹窗关闭时把属性留下。
     */
    if (root.getAttribute('data-theme') !== 'tui') return undefined;
    const term = getTerminal();
    const paneScheme = term && term.paneId ? termScheme(term) : '';
    // 非 tui 配色下 termScheme 会回退成会话配色（traditional 之类），
    // 那不是合法的 palette key，写进去只会让变量全部失效。
    if (!['green', 'amber', 'cyan', 'gray', 'macos'].includes(paneScheme)) return undefined;
    const before = root.getAttribute('data-tui-scheme');
    if (before === paneScheme) return undefined;
    root.setAttribute('data-tui-scheme', paneScheme);
    return () => {
      if (before) root.setAttribute('data-tui-scheme', before);
      else root.removeAttribute('data-tui-scheme');
    };
  }, []);

  useEffect(() => {
    const token = {};
    depthStack.push(token);
    depth.current = depthStack.length;

    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      if (depthStack[depthStack.length - 1] !== token) return;
      event.stopPropagation();
      closeRef.current(reasonRef.current);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const idx = depthStack.indexOf(token);
      if (idx >= 0) depthStack.splice(idx, 1);
    };
    // The listener is installed once per mounted dialog; the latest callbacks
    // are read through refs, so an empty dependency list is intentional.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onBackdropMouseDown = (event) => {
    if (event.target !== event.currentTarget) return;
    if (depth.current !== depthStack.length) return;
    if (typeof backdropRef.current === 'function') backdropRef.current();
  };

  const style =
    mode === 'max'
      ? { width: 'calc(100vw - 32px)', maxWidth: 'calc(100vw - 32px)', height: 'calc(100vh - 32px)' }
      : { width, maxWidth: '94vw' };

  const body = (
    <div
      className={`dialog sheet dialog--${mode}`}
      role="dialog"
      aria-label={title}
      style={style}
    >
      <div className="dialog-title">
        <span className="dialog-title-text">{title}</span>
        <div className="dialog-actions">
          {resizable && (
            <>
              <button
                type="button"
                className="dlg-win"
                title={mode === 'min' ? '还原' : '最小化'}
                aria-label={mode === 'min' ? '还原' : '最小化'}
                onClick={() => setMode(mode === 'min' ? 'normal' : 'min')}
              >
                {mode === 'min' ? '▣' : '—'}
              </button>
              <button
                type="button"
                className="dlg-win"
                title={mode === 'max' ? '还原' : '最大化'}
                aria-label={mode === 'max' ? '还原' : '最大化'}
                onClick={() => setMode(mode === 'max' ? 'normal' : 'max')}
              >
                {mode === 'max' ? '❐' : '▢'}
              </button>
            </>
          )}
          <button
            type="button"
            className="dlg-close"
            title="关闭"
            aria-label="关闭"
            onClick={() => closeRef.current(reasonRef.current)}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>
      {mode !== 'min' && <div className="dialog-body">{children}</div>}
      {mode !== 'min' && footer ? <div className="dialog-footer">{footer}</div> : null}
    </div>
  );

  return (
    <div
      className={`overlay${anchorRect ? ' overlay-anchored' : ''}`}
      onMouseDown={onBackdropMouseDown}
      /*
       * 有 anchor 时用固定定位把遮罩压到窗格矩形上，
       * 弹窗自然就居中在那个窗格里（而不是整窗中央）。
       */
      style={
        anchorRect
          ? {
              top: `${anchorRect.top}px`,
              left: `${anchorRect.left}px`,
              width: `${anchorRect.width}px`,
              height: `${anchorRect.height}px`,
              /*
               * 必须显式写 right / bottom 为 auto。
               *
               * 之前用 `inset: 'auto'` 想一次抵消 CSS 里的 `inset: 0`，
               * 但 inset 是较新的简写属性，某些 WebView2 版本不认，
               * 于是 CSS 的 right:0 / bottom:0 仍然生效 ——
               * 遮罩被同时按 top+left+width+height 和 right+bottom 约束，
               * 弹窗就被挤到窗格右下角，而不是正中间。
               */
              right: 'auto',
              bottom: 'auto',
              padding: 0,
            }
          : undefined
      }
    >
      {typeof onSubmit === 'function' ? (
        <form
          className="dialog-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {body}
        </form>
      ) : (
        body
      )}
    </div>
  );
}
