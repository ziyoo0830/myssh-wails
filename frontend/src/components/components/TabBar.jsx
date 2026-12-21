import React, { useEffect, useRef } from 'react';
import { useApp, activateTab, closeTab, tabAggregateAgent } from '../store.js';
import { STATE_LABEL } from '../lib/agent-detect.js';
import '../workspace.css';

export default function TabBar() {
  const s = useApp();
  const barRef = useRef(null);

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
        const agent = tabAggregateAgent(tab);
        const activePane = tab.panes.find((p) => p.id === tab.activePaneId) || tab.panes[0];
        const attention = agent && (agent.state === 'blocked' || agent.state === 'done');
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={active}
            data-tab-id={tab.id}
            className={`tab${active ? ' active' : ''}${
              attention ? ` attention attention-${agent.state}` : ''
            }`}
            title={agent ? `${tab.title} · ${STATE_LABEL[agent.state] || agent.state}` : tab.title}
            onClick={() => activateTab(tab.id)}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeTab(tab.id);
              }
            }}
          >
            <span
              className={`tab-dot ${activePane ? activePane.status : 'idle'}`}
              aria-hidden="true"
            />
            <span className="tab-title">{tab.title}</span>
            {tab.panes.length > 1 && (
              <span className="tab-split" title={`${tab.panes.length} 个窗格`}>
                {tab.panes.length}
              </span>
            )}
            {agent && (
              <span
                className={`tab-agent show ${agent.state}`}
                title={`${agent.label || '代理'} · ${STATE_LABEL[agent.state] || agent.state}`}
              >
                {STATE_LABEL[agent.state] || agent.state}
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
