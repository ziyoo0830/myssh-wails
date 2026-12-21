import React, { useState } from 'react';
import { closeDialog, toast } from '../../store.js';
import DialogShell from './DialogShell.jsx';

/**
 * 首次引导：介绍「agent 状态自动汇报」，并在没有通知权限时引导开启。
 * 只显示一次（localStorage: myssh.agentIntroShown）。
 */
export default function NotifyIntroDialog({ dialog }) {
  const [busy, setBusy] = useState(false);
  const [perm, setPerm] = useState(() => {
    if (typeof window === 'undefined' || typeof window.Notification !== 'function') return 'unsupported';
    return window.Notification.permission;
  });

  const dismiss = () => {
    try {
      localStorage.setItem('myssh.agentIntroShown', '1');
    } catch {
      /* 隐私模式下写不进去也无所谓 */
    }
    closeDialog(dialog.id, false);
  };

  const enable = async () => {
    setBusy(true);
    try {
      if (typeof window === 'undefined' || typeof window.Notification !== 'function') {
        toast('当前环境不支持桌面通知');
        dismiss();
        return;
      }
      const result = await window.Notification.requestPermission();
      setPerm(result);
      if (result === 'granted') toast('桌面通知已开启');
      else toast('没有获得通知权限，可以在系统设置里手动允许');
    } catch {
      toast('请求通知权限失败');
    } finally {
      setBusy(false);
    }
  };

  const needPerm = perm !== 'granted';

  return (
    <DialogShell
      title="Agent 状态会自动汇报"
      width={500}
      onClose={dismiss}
      closeReason={false}
      footer={
        <>
          <button type="button" className="btn primary" onClick={dismiss}>
            知道了
          </button>
          {needPerm && perm !== 'unsupported' && (
            <button type="button" className="btn" onClick={enable} disabled={busy}>
              {busy ? '请求中…' : '开启桌面通知'}
            </button>
          )}
        </>
      }
    >
      <p className="notify-intro-text">
        MySSH 会盯着每台连着的主机上的 agent，状态一变就提示你，不用一直盯终端：
      </p>
      <ul className="dock-help-list">
        <li>
          <b>干完了</b> —— agent 回到输入框，等你派下一个任务
        </li>
        <li>
          <b>在等你确认</b> —— agent 弹了确认框（比如要删文件、要执行命令）
        </li>
        <li>
          <b>出错了</b> —— 画面里出现报错
        </li>
      </ul>
      <p className="notify-intro-text">
        按 <b>Ctrl+K</b> 随时看所有 agent 的当前状态；agent 跑在 tmux 里，关掉窗口也不会中断。
      </p>
    </DialogShell>
  );
}
