import React from 'react';
import { useApp } from '../store.js';
import '../dialogs.css';
import { lazyDialog } from './LazyDialog.jsx';

/*
 * 常用的（确认框、输入框、快速连接）直接静态引入 —— 它们要立刻响应。
 * 其余按需加载：用户平时不打开，没必要在启动时全部解析。
 */
import ConfirmDialog from './dialogs/Confirm.jsx';
import PromptDialog from './dialogs/Prompt.jsx';
import QuickConnectDialog from './dialogs/QuickConnect.jsx';

/* 懒加载：这些打开频率低，切成独立 chunk */
const PropertiesDialog = lazyDialog(() => import('./dialogs/Properties.jsx'));
const KnownHostsDialog = lazyDialog(() => import('./dialogs/KnownHosts.jsx'));
const AboutDialog = lazyDialog(() => import('./dialogs/About.jsx'));
const ShortcutsDialog = lazyDialog(() => import('./dialogs/Shortcuts.jsx'));
const SettingsDialog = lazyDialog(() => import('./dialogs/Settings.jsx'));
const AgentStatusDialog = lazyDialog(() => import('./dialogs/AgentStatus.jsx'));
const DockHelpDialog = lazyDialog(() => import('./dialogs/DockHelp.jsx'));
const NotifyIntroDialog = lazyDialog(() => import('./dialogs/NotifyIntro.jsx'));

/*
 * DialogHost renders the dialog stack held in `state.dialogs`.
 * Each entry is { id, type, props } and is closed through closeDialog(id, result).
 *
 * Unknown types (e.g. the legacy 'sftp' / 'agent-center' requests, which belong
 * to panels rather than dialogs) render nothing at all.
 *
 * Every entry renders its own fixed `.overlay`; they are siblings in
 * `state.dialogs` order, so later dialogs paint (and receive Escape) first.
 */
export default function DialogHost() {
  const s = useApp();
  if (!s.dialogs.length) return null;

  const folders = (s.data && s.data.folders) || [];

  const items = [];
  for (const dialog of s.dialogs) {
    switch (dialog.type) {
      case 'confirm':
        items.push(<ConfirmDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'prompt':
        items.push(<PromptDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'quick-connect':
        items.push(
          <QuickConnectDialog
            key={dialog.id}
            dialog={{ ...dialog, props: { ...(dialog.props || {}), folders } }}
          />
        );
        break;
      case 'properties':
        items.push(<PropertiesDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'known-hosts':
        items.push(<KnownHostsDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'about':
        items.push(<AboutDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'shortcuts':
        items.push(<ShortcutsDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'dock-help':
        items.push(<DockHelpDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'agents':
      case 'hermes':
        items.push(<AgentStatusDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'notify-intro':
        items.push(<NotifyIntroDialog key={dialog.id} dialog={dialog} />);
        break;
      case 'settings':
        items.push(<SettingsDialog key={dialog.id} dialog={dialog} />);
        break;
      default:
        // Unknown / non-dialog types are ignored.
        break;
    }
  }

  return items.length ? <>{items}</> : null;
}
