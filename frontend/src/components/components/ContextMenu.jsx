import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useApp, hideContextMenu } from '../store.js';
import Icon from './Icon.jsx';

export default function ContextMenu() {
  const s = useApp();
  const menu = s.contextMenu;
  const ref = useRef(null);
  const [pos, setPos] = useState(null);

  useEffect(() => {
    if (!menu) return;
    const hide = () => hideContextMenu();
    /*
     * Esc 关闭。
     * 用捕获阶段并 preventDefault，避免 Esc 同时被终端当成按键发到远端
     * （vim / readline 里的 Esc 是常用键，不能误发）。
     */
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      hide();
    };
    document.addEventListener('click', hide);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', hide);
    return () => {
      document.removeEventListener('click', hide);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', hide);
    };
  }, [menu]);

  /*
   * 菜单靠近屏幕下边缘/右边缘时会被裁掉：渲染后量一次实际尺寸，
   * 放不下就往上/往左翻，保证整块菜单都在窗口里。
   */
  useLayoutEffect(() => {
    if (!menu) {
      setPos(null);
      return;
    }
    const el = ref.current;
    if (!el) return;
    const pad = 6;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = menu.x;
    let top = menu.y;
    if (left + rect.width + pad > vw) left = Math.max(pad, vw - rect.width - pad);
    if (top + rect.height + pad > vh) {
      const above = menu.y - rect.height - 4;
      top = above >= pad ? above : Math.max(pad, vh - rect.height - pad);
    }
    setPos({ left, top });
  }, [menu]);

  if (!menu) return null;
  const style = pos
    ? { left: pos.left, top: pos.top }
    : { left: Math.max(4, menu.x), top: Math.max(4, menu.y), visibility: 'hidden' };
  return (
    <div
      id="contextMenu"
      ref={ref}
      className="open"
      style={style}
      onClick={(e) => e.stopPropagation()}
    >
      {menu.items.map((item, index) =>
        item.sep ? (
          <div key={`sep-${index}`} className="menu-sep" />
        ) : (
          <div
            key={`${item.label || 'item'}-${index}`}
            className={`menu-item${item.disabled ? ' disabled' : ''}`}
            onClick={() => {
              if (item.disabled) return;
              hideContextMenu();
              if (typeof item.action === 'function') item.action();
            }}
          >
            {item.icon && (
              <span className="menu-icon" aria-hidden="true">
                <Icon name={item.icon} />
              </span>
            )}
            <span>{item.label}</span>
            {item.shortcut && <span className="shortcut">{item.shortcut}</span>}
          </div>
        )
      )}
    </div>
  );
}
