import React, { useEffect, useRef, useState } from 'react';
import Icon from './Icon.jsx';

export default function FindBar({ session, onClose }) {
  const inputRef = useRef(null);
  const [value, setValue] = useState(() => (session && session.findQuery) || '');

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  const next = () => {
    if (session) session.findNext(value);
  };

  const previous = () => {
    if (session) session.findPrevious(value);
  };

  const close = () => {
    if (typeof onClose === 'function') {
      onClose();
      return;
    }
    if (session) session.toggleFind(false);
  };

  return (
    <div className="findbar show">
      <input
        ref={inputRef}
        type="search"
        value={value}
        placeholder="在当前终端中查找…"
        spellCheck="false"
        onChange={(event) => {
          const text = event.target.value;
          setValue(text);
          if (session) session.setFindQuery(text);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            if (event.shiftKey) previous();
            else next();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            close();
            if (session) session.focus();
          }
        }}
      />
      <button
        className="icon-btn"
        type="button"
        data-find="prev"
        title="上一个 (Shift+Enter)"
        onMouseDown={(event) => event.preventDefault()}
        onClick={previous}
      >
        <Icon name="up" />
      </button>
      <button
        className="icon-btn"
        type="button"
        data-find="next"
        title="下一个 (Enter)"
        onMouseDown={(event) => event.preventDefault()}
        onClick={next}
      >
        <Icon name="go" />
      </button>
      <span className="find-hint">Enter 下一个 · Esc 关闭</span>
      <button
        className="icon-btn"
        type="button"
        data-find="close"
        title="关闭"
        onMouseDown={(event) => event.preventDefault()}
        onClick={close}
      >
        <Icon name="close" />
      </button>
    </div>
  );
}
