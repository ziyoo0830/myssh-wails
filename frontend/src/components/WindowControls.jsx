import React, { useEffect, useState } from 'react';

/**
 * macOS-style window controls (close / minimize / maximize).
 *
 * The Electron desktop build runs a frameless window so no OS title bar steals
 * a row of height from the terminal panes; these buttons drive the real window
 * over the preload bridge. In a plain browser there is no bridge, so the
 * component renders nothing and the layout is unchanged.
 */
function bridge() {
  return typeof window !== 'undefined' && window.__mysshWindow && window.__mysshWindow.active
    ? window.__mysshWindow
    : null;
}

export default function WindowControls({ vertical = false, onlyClose = false }) {
  const api = bridge();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!api) return undefined;
    let alive = true;
    if (typeof api.state === 'function') {
      Promise.resolve(api.state())
        .then((state) => {
          if (alive && state) setMaximized(Boolean(state.maximized));
        })
        .catch(() => {});
    }
    const off = typeof api.onChange === 'function' ? api.onChange((state) => {
      if (alive && state) setMaximized(Boolean(state.maximized));
    }) : () => {};
    return () => {
      alive = false;
      if (typeof off === 'function') off();
    };
  }, [api]);

  if (!api) return null;

  const call = (fn) => (event) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      const result = fn();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* window already gone */
    }
  };

  return (
    <div
      className={`window-controls${vertical ? ' vertical' : ''}`}
      role="group"
      aria-label="窗口控制"
    >
      <button
        type="button"
        className="wc-dot close"
        id="winClose"
        title="关闭窗口"
        aria-label="关闭窗口"
        onClick={call(() => api.close())}
      >
        <svg viewBox="0 0 8 8" aria-hidden="true">
          <path d="M1.5 1.5 L6.5 6.5 M6.5 1.5 L1.5 6.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" fill="none" />
        </svg>
      </button>
      {!onlyClose && (
        <>
          <button
            type="button"
            className="wc-dot min"
            id="winMin"
            title="最小化"
            aria-label="最小化"
            onClick={call(() => api.minimize())}
          >
            <svg viewBox="0 0 8 8" aria-hidden="true">
              <path d="M1.5 4 L6.5 4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" fill="none" />
            </svg>
          </button>
          <button
            type="button"
            className="wc-dot zoom"
            id="winMax"
            title={maximized ? '还原' : '最大化'}
            aria-label={maximized ? '还原窗口' : '最大化'}
            onClick={call(() => api.toggleMaximize())}
          >
            <svg viewBox="0 0 8 8" aria-hidden="true">
              {maximized ? (
                <path d="M2 3 V2 H6 V6 H5 M2 3 H5 V6 H2 Z" stroke="currentColor" strokeWidth="1.1" fill="none" strokeLinejoin="round" />
              ) : (
                <path d="M2 2 H6 V6 H2 Z" stroke="currentColor" strokeWidth="1.1" fill="none" strokeLinejoin="round" />
              )}
            </svg>
          </button>
        </>
      )}
    </div>
  );
}
