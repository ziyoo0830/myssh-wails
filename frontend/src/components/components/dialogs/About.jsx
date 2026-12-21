import React from 'react';
import { closeDialog } from '../../store.js';
import DialogShell from './DialogShell.jsx';
import Icon from '../Icon.jsx';

export default function AboutDialog({ dialog }) {
  const close = () => closeDialog(dialog.id, true);
  return (
    <DialogShell
      title="关于 MySSH"
      width={480}
      onClose={close}
      closeReason={true}
      onBackdrop={close}
      footer={
        <button type="button" className="btn primary" onClick={close}>
          确定
        </button>
      }
    >
      <div className="about-hero">
        <span className="about-logo" aria-hidden="true">
          <Icon name="app" />
        </span>
        <div className="about-name">MySSH</div>
        <div className="about-version">版本 1.0.0 · Web 版 SSH 终端</div>
      </div>
      <div className="about-copy">
        <p>后端：Node.js + ssh2（真实 SSH2 协议、PTY、SFTP、主机密钥 TOFU）。</p>
        <p>前端：xterm.js（256 色终端、链接、查找、字体缩放）。</p>
        <p>会话与主机密钥保存在本机 data 目录。</p>
      </div>
    </DialogShell>
  );
}
