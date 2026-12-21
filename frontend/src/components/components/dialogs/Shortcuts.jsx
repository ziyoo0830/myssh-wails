import React from 'react';
import { closeDialog } from '../../store.js';
import DialogShell from './DialogShell.jsx';

const SHORTCUTS = [
  ['Ctrl+N', '新建会话'],
  ['Alt+Q', '快速连接'],
  ['Ctrl+W', '关闭当前标签页'],
  ['Ctrl+Tab / Ctrl+Shift+Tab', '切换标签页'],
  ['Ctrl+1 … Ctrl+9', '跳转到指定标签页'],
  ['Ctrl+Shift+C / Ctrl+Shift+V', '复制 / 粘贴'],
  ['Ctrl+F', '在当前终端中查找'],
  ['Ctrl+Shift+F', '打开 / 关闭查找栏'],
  ['Ctrl+Shift+S', '打开 SFTP 面板'],
  ['Ctrl+Shift+L', '开始 / 停止会话日志'],
  ['Ctrl+= / Ctrl+-', '放大 / 缩小终端字体'],
  ['F11', '切换全屏'],
  ['Esc', '关闭对话框 / 查找栏'],
];

export default function ShortcutsDialog({ dialog }) {
  const close = () => closeDialog(dialog.id, true);
  return (
    <DialogShell
      title="键盘快捷键"
      width={480}
      onClose={close}
      closeReason={true}
      onBackdrop={close}
      footer={
        <button type="button" className="btn primary" onClick={close}>
          关闭
        </button>
      }
    >
      <table className="sheet-table shortcuts-table">
        <tbody>
          {SHORTCUTS.map(([key, description]) => (
            <tr key={key}>
              <td className="shortcut-key-cell">
                <kbd className="shortcut-key">{key}</kbd>
              </td>
              <td className="shortcut-desc">{description}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </DialogShell>
  );
}
