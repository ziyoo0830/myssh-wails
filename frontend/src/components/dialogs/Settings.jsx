import React from 'react';
import { closeDialog, setSettings, useApp } from '../../store.js';
import DialogShell from './DialogShell.jsx';

const THEMES = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'crt', label: 'SecureCRT' },
  { value: 'tui', label: 'TUI（终端风）' },
];

/*
 * TUI 配色变体。
 *
 * 和 theme 分开：theme 控制骨架（方角/等宽/去阴影），
 * 配色只换颜色。用户可以在保持 TUI 风格的前提下换氛围。
 */
const TUI_SCHEMES = [
  { value: 'green', label: '绿色磷光' },
  { value: 'amber', label: '琥珀色' },
    { value: 'cyan', label: '青白色' },
    { value: 'gray', label: '灰白' },
    { value: 'macos', label: 'macOS' },
  ];

/**
 * 偏好设置：状态栏开关与外观主题。
 * 每一项立即生效（写入 settings 并持久化），没有「确定 / 取消」的语义差异，
 * 所以底部只留一个「完成」。
 */
export default function SettingsDialog({ dialog }) {
  const s = useApp();
  const settings = s.settings || {};
  const close = () => closeDialog(dialog.id, true);
  const patch = (value) => setSettings(value);

  return (
    <DialogShell
      title="偏好设置"
      width={460}
      onClose={close}
      closeReason={true}
      onBackdrop={close}
      footer={
        <button type="button" className="btn primary" onClick={close}>
          完成
        </button>
      }
    >
      <div className="settings-group">
        <div className="settings-group-title">界面</div>
                <label className="settings-row" htmlFor="setShowStatus">
          <span className="settings-label">
            显示状态栏
            <small>底部的连接状态、终端尺寸与时间</small>
          </span>
          <input
            id="setShowStatus"
            type="checkbox"
            className="settings-switch"
            checked={Boolean(settings.showStatus)}
            onChange={(event) => patch({ showStatus: event.target.checked })}
          />
        </label>
      </div>

      <div className="settings-group">
        <div className="settings-group-title">外观</div>
        <div className="settings-segmented" role="radiogroup" aria-label="外观">
          {THEMES.map((theme) => (
            <button
              key={theme.value}
              type="button"
              role="radio"
              aria-checked={(settings.theme || 'system') === theme.value}
              className={`settings-seg${(settings.theme || 'system') === theme.value ? ' active' : ''}`}
              onClick={() => patch({ theme: theme.value })}
            >
              {theme.label}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-group">
        <div className="settings-group-title">TUI</div>

          {/*
           * 配色只在 TUI 主题下有效。
           * 条件渲染而不是禁用 —— 看不到的东西不该占版面。
           */}
          {(settings.theme || 'system') === 'tui' && (
            <div className="settings-row settings-row-col">
              <span className="settings-label">
                TUI 配色
                <small>Alt+T 快速循环切换</small>
              </span>
              <div className="settings-segmented" role="radiogroup" aria-label="TUI 配色">
                {TUI_SCHEMES.map((sc) => (
                  <button
                    key={sc.value}
                    type="button"
                    role="radio"
                    aria-checked={(settings.tuiScheme || 'green') === sc.value}
                    className={'settings-seg' + ((settings.tuiScheme || 'green') === sc.value ? ' active' : '')}
                    onClick={() => patch({ tuiScheme: sc.value })}
                  >
                    {sc.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        <label className="settings-row" htmlFor="setTuiPrompt">
          <span className="settings-label">
            连接时注入 TUI 提示符
            <small>只对本次会话 export PS1，不改服务器文件；带启动命令（tmux attach 等）的会话不注入</small>
          </span>
          <input
            id="setTuiPrompt"
            type="checkbox"
            className="settings-switch"
            checked={Boolean(settings.tuiPrompt)}
            onChange={(event) => patch({ tuiPrompt: event.target.checked })}
          />
        </label>
      </div>
    </DialogShell>
  );
}
