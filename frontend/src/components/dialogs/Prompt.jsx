import React, { useEffect, useRef, useState } from 'react';
import { closeDialog } from '../../store.js';
import DialogShell from './DialogShell.jsx';

export default function PromptDialog({ dialog }) {
  const { title, label, value, placeholder, okLabel } = dialog.props || {};
  const [text, setText] = useState(value == null ? '' : String(value));
  const inputRef = useRef(null);

  useEffect(() => {
    setTimeout(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.select();
      }
    }, 30);
  }, []);

  const resolve = (result) => closeDialog(dialog.id, result);
  const submit = () => resolve(text);

  return (
    <DialogShell
      title={title || '输入'}
      width={430}
      onClose={() => resolve(null)}
      closeReason={null}
      onBackdrop={() => resolve(null)}
      onSubmit={submit}
      footer={
        <>
          <button type="button" className="btn" onClick={() => resolve(null)}>
            取消
          </button>
          <button type="submit" className="btn primary">
            {okLabel || '确定'}
          </button>
        </>
      }
    >
      <div className="prompt-row">
        {label ? <label htmlFor={`prompt-input-${dialog.id}`}>{label}</label> : null}
        <input
          id={`prompt-input-${dialog.id}`}
          ref={inputRef}
          type="text"
          value={text}
          spellCheck={false}
          placeholder={placeholder || ''}
          onChange={(event) => setText(event.target.value)}
        />
      </div>
    </DialogShell>
  );
}
