import React, { useEffect, useRef } from 'react';
import { useApp, activateTab, closeTab } from '../store.js';
import '../workspace.css';

export default function TabBar() {
  const s = useApp();
  const barRef = useRef(null);

  /*
   * 把一个标签页里所有窗格的状态聚合成一个「最需要关注」的状态。
   *
   * 之前只看 activePane：多窗格时，旁边窗格断线了标签上完全看不出来。
   * 优先级从高到低 —— 有错误就看错误，有断线就看断线，
   * 全连着才显示绿色。
   *
   * 这样一眼就能看出"哪个标签页出事了"，不用逐个点进去看。
   */
  const aggregateStatus = (tab) => {
    const panes = tab.panes || [];
    if (!panes.length) return 'idle';
    const states = panes.map((p) => p.status || 'idle');
    if (states.includes('error')) return 'error';
    if (states.includes('disconnected')) return 'disconnected';
    if (states.includes('connecting')) return 'connecting';
    if (states.every((x) => x === 'connected')) return 'connected';
    // 混合（连上 + 空闲）：说明还有窗格没连
    return states.includes('connected') ? 'connecting' : 'idle';
  };

  // Keep the active tab visible when the strip overflows, without scrolling
  // any ancestor: #tabbar is the only horizontal scroll container here.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const active = bar.querySelector('.tab.active');
    if (!active) return;
    const left = active.offsetLeft;
    const right = left + active.offsetWidth;
    const viewLeft = bar.scrollLeft;
    const viewRight = viewLeft + bar.clientWidth;
    if (left < viewLeft) {
      bar.scrollTo({ left: Math.max(0, left - 8), behavior: 'smooth' });
    } else if (right > viewRight) {
      bar.scrollTo({ left: right - bar.clientWidth + 8, behavior: 'smooth' });
    }
  }, [s.activeTabId, s.tabs.length]);

  return (
    <div id="tabbar" role="tablist" aria-label="会话标签页" ref={barRef}>
      {s.tabs.map((tab) => {
        const active = tab.id === s.activeTabId;
        const status = aggregateStatus(tab);
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={active}
            data-tab-id={tab.id}
            /*
             * data-status 让 CSS 可以给整个标签上色（不只那个小圆点），
             * 断线/出错的标签一眼能看出来。
             */
            data-status={status}
            className={`tab${active ? ' active' : ''} tab-status-${status}`}
            title={
              status === 'error'
                ? `${tab.title}（有窗格出错）`
                : status === 'disconnected'
                  ? `${tab.title}（已断开）`
                  : status === 'connecting'
                    ? `${tab.title}（连接中）`
                    : tab.title
            }
            onClick={() => activateTab(tab.id)}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeTab(tab.id);
              }
            }}
          >
            <span
              className={`tab-dot ${status}`}
              aria-hidden="true"
            />
            <span className="tab-title">{tab.title}</span>
            {tab.panes.length > 1 && (
              <span className="tab-split" title={`${tab.panes.length} 个窗格`}>
                {tab.panes.length}
              </span>
            )}
            <button
              type="button"
              className="tab-close"
              title="关闭标签页"
              aria-label={`关闭 ${tab.title}`}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                closeTab(tab.id);
              }}
            >
              ✕
            </button>
          </div>
        );
      })}
    </div>
  );
}
