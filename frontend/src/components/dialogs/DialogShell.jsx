import React, { useEffect, useRef, useState } from 'react';
import Icon from '../Icon.jsx';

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
    <div className="overlay" onMouseDown={onBackdropMouseDown}>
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
