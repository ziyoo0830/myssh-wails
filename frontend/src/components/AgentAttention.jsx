import { useEffect, useRef } from 'react';
import {
  activatePane,
  activateTab,
  getState,
  subscribe,
  toast,
} from '../store.js';

const ATTENTION_STATES = new Set(['blocked', 'done']);

function attentionBody(tab) {
  const agent = tab.agent || {};
  const label = agent.label || agent.kind || '代理';
  return agent.state === 'blocked' ? `${label} 等待确认` : `${label} 完成`;
}

function showDesktopNotification(tab) {
  if (
    typeof window === 'undefined' ||
    typeof window.Notification !== 'function' ||
    window.Notification.permission !== 'granted'
  ) {
    return false;
  }
  const body = attentionBody(tab);
  try {
    const notification = new window.Notification(`MySSH — ${tab.name}`, {
      body,
      tag: `myssh-agent-${tab.id}`,
    });
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        /* ignore */
      }
      activatePane(tab.tabId, tab.id);
      try {
        notification.close();
      } catch {
        /* ignore */
      }
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * Headless watcher: notify when an agent on an inactive tab transitions into
 * "blocked" or "done".  Mount it once in App; it renders nothing.
 */
export default function AgentAttention() {
  const previous = useRef(new Map());

  useEffect(() => {
    const states = previous.current;
    states.clear();
    const initial = getState();
    for (const tab of initial.tabs) {
      for (const pane of tab.panes) {
        states.set(pane.id, pane.agent ? pane.agent.state || null : null);
      }
    }

    return subscribe(() => {
      const state = getState();
      const seen = new Set();
      for (const tab of state.tabs) {
        for (const pane of tab.panes) {
          seen.add(pane.id);
          const next = pane.agent ? pane.agent.state || null : null;
          const hadPrevious = states.has(pane.id);
          const before = states.get(pane.id);
          states.set(pane.id, next);

          if (!hadPrevious || before === next) continue;
          if (tab.id === state.activeTabId && pane.id === tab.activePaneId) continue;
          if (!ATTENTION_STATES.has(next)) continue;
          if (!state.settings.notify) continue;

          const target = { ...pane, tabId: tab.id, name: pane.name || tab.title };
          const shown = showDesktopNotification(target);
          if (!shown) toast(`${target.name} · ${attentionBody(target)}`);
        }
      }
      for (const id of states.keys()) {
        if (!seen.has(id)) states.delete(id);
      }
    });
  }, []);

  return null;
}
