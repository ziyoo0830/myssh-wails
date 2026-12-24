import React, { useEffect, useState } from 'react';
import { useApp } from '../store.js';

/*
 * 提示条。
 *
 * 位置策略：跟随当前聚焦的窗格，显示在该窗格底部居中。
 *
 * 为什么不是固定在窗口底部：
 *   分屏后窗口底部可能是另一个窗格的区域。
 *   用户在左上窗格按 Alt+T，提示却出现在右下角 ——
 *   视线要跳很远，甚至以为是在说别的窗格。
 *
 * 实现：读 .pane.focused 的 bounding rect，
 * 用 fixed 定位贴到它的底边。没有聚焦窗格（欢迎页）时
 * 退回窗口底部居中。
 */
export default function ToastHost() {
  const s = useApp();
  const last = s.toasts[s.toasts.length - 1];
  const [pos, setPos] = useState(null);

  /*
   * 每条新提示都重新算一次位置：
   *   窗格可能刚分屏、刚改过大小，位置会变。
   * 依赖 last.id 而不是整个 last —— 消息内容变了但位置没变时不用重算。
   */
  useEffect(() => {
    if (!last) {
      setPos(null);
      return;
    }
    const el = document.querySelector('.pane.focused');
    if (!el) {
      setPos(null); // 欢迎页：用默认底部居中
      return;
    }
    const r = el.getBoundingClientRect();
    setPos({
      left: r.left + r.width / 2,
      top: r.bottom - 48, // 距窗格底边留一点余量
    });
  }, [last && last.id]);

  const style = pos
    ? { left: `${pos.left}px`, top: `${pos.top}px`, bottom: 'auto', transform: 'translate(-50%, 0)' }
    : undefined;

  return (
    <div id="toast" className={last ? 'show' : ''} style={style}>
      {last ? last.message : ''}
    </div>
  );
}
