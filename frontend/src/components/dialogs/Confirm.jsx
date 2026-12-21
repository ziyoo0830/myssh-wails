import React, { useRef, useEffect } from 'react';
import { closeDialog } from '../../store.js';
import DialogShell from './DialogShell.jsx';

/*
 * Plain-text rendering for confirm messages. The store contract passes a
 * string; it may contain "<br>" / "<b>" from legacy callers, which we
 * intentionally do NOT interpret as HTML (no dangerouslySetInnerHTML):
 * tags are stripped and <br> becomes a line break.
 */
function plainMessage(message) {
  const raw = String(message == null ? '' : message);
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

export default function ConfirmDialog({ dialog }) {
  /*
   * anchor 是可选的门窗元素（通常是窗格），传了就把弹窗居中在那个
   * 元素里。关闭窗格这类操作从窗格内部触发，居中在窗格上更贴合上下文。
   */
  const { title, message, danger, okLabel, cancelLabel, anchor } = dialog.props || {};
  const okRef = useRef(null);

  useEffect(() => {
    if (okRef.current) okRef.current.focus();
  }, []);

  const resolve = (value) => closeDialog(dialog.id, value);

  return (
    <DialogShell
      title={title || '确认'}
      width={420}
      anchor={anchor}
      onClose={() => resolve(false)}
      closeReason={false}
      onBackdrop={() => resolve(false)}
      footer={
        <>
          <button type="button" className="btn" onClick={() => resolve(false)}>
            {cancelLabel || '取消'}
          </button>
          <button
            ref={okRef}
            type="button"
            className={`btn${danger ? ' danger' : ' primary'}`}
            onClick={() => resolve(true)}
          >
            {okLabel || '确定'}
          </button>
        </>
      }
    >
      <div className="confirm-message">
        <p>{plainMessage(message)}</p>
      </div>
    </DialogShell>
  );
}
