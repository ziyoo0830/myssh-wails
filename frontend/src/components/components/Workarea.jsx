import React from 'react';
import { useApp } from '../store.js';
import TabBar from './TabBar.jsx';
import SplitView from './SplitView.jsx';
import Welcome from './Welcome.jsx';

export default function Workarea() {
  const s = useApp();
  return (
    <section id="workarea">
      {/*
       * A single tab needs no tab strip: its row would only repeat the session
       * name that the sidebar and the pane's hover label already show, so the
       * 30px goes to the terminal instead.
       */}
      {s.tabs.length !== 1 && <TabBar />}
      <div id="panes">
        {s.tabs.map((tab) => (
          <div key={tab.id} className={`tab-layout${tab.id === s.activeTabId ? ' active' : ''}`}>
            <SplitView tab={tab} node={tab.layout} tabActive={tab.id === s.activeTabId} />
          </div>
        ))}
      </div>
      {!s.tabs.length && <Welcome />}
    </section>
  );
}
