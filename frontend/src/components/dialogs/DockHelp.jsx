import React from 'react';
import { closeDialog } from '../../store.js';
import DialogShell from './DialogShell.jsx';

const SECTIONS = [
  {
    title: '连接会话',
    lines: [
      '启动后是欢迎页：点已保存的会话直接连，或按 Alt+Q 快速连接、Ctrl+N 新建会话。',
      '会话、主机密钥都保存在本机数据目录，换机器不会带过去。',
    ],
  },
  {
    title: '分屏与窗格',
    lines: [
      '终端里右键：新建窗格（左/右/上/下）、复制窗格、SFTP、复制粘贴、关闭窗格。',
      'Ctrl+Shift+D 左右分屏，Ctrl+Shift+E 上下分屏；分隔线可拖动调整比例。',
      'Alt+1 … Alt+9 直接跳到第 N 个窗格；每个窗格右上角显示连接地址和状态图标。',
      'Ctrl+滚轮 调整终端字号。',
    ],
  },
  {
    title: '文件传输',
    lines: [
      '终端里执行 rz 会弹出选择文件对话框，选好后上传；sz 直接下载到系统「下载」文件夹。',
      '右键 → SFTP窗口 打开该窗格对应的 SFTP 面板，支持浏览、上传、下载、改名、删除。',
      '传输按 8 MB 分块，单文件大小不受限制。',
    ],
  },
  {
    title: 'Hermes 工作区',
    lines: [
      '按 Ctrl+K 直接打开「Agent 状态」，可以看到远端 hermes / agent2 / agent3… 的状态。',
      '点「前台」会在当前标签页右侧开一个新窗格，自动 tmux attach 到对应会话。',
      'agent 跑在 tmux 里，关掉客户端或断开 SSH 都不会中断，下次接入还在原处。',
    ],
  },
  {
    title: '界面与状态栏',
    lines: [
      '状态栏默认不显示：在「偏好设置」里打开。',
      '外观可选 跟随系统 / 浅色 / 深色 / SecureCRT，在「偏好设置」里切换。',
      '没有侧边栏：常用操作走快捷键或终端里的右键菜单。',
    ],
  },
];

/** 帮助：把常用操作说明集中在一个对话框里。 */
export default function DockHelpDialog({ dialog }) {
  const close = () => closeDialog(dialog.id, true);
  return (
    <DialogShell
      title="帮助"
      width={560}
      onClose={close}
      closeReason={true}
      onBackdrop={close}
      footer={
        <button type="button" className="btn primary" onClick={close}>
          知道了
        </button>
      }
    >
      {SECTIONS.map((section) => (
        <div className="settings-group" key={section.title}>
          <div className="settings-group-title">{section.title}</div>
          <ul className="dock-help-list">
            {section.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ))}
    </DialogShell>
  );
}
