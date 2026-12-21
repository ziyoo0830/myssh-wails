import React, { useEffect, useRef, useState } from 'react';

/** 1.2 MB / 340 KB —— 传输进度里的体积显示。 */
function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

/**
 * SecureCRT 风格的 ZMODEM 传输对话框：
 * 文件名、已传输字节、已用时间、传输速率、剩余时间、进度条、取消。
 */
export default function ZmodemDialog({ zmodem, progress: progressProp, onFiles, onCancel }) {
  const upload = Boolean(zmodem && zmodem.upload);
  const progress = progressProp || (zmodem && zmodem.progress) || null;

  const startRef = useRef(0);
  const prevRef = useRef({ done: 0, t: 0 });
  const [rate, setRate] = useState(0);
  const [, forceTick] = useState(0);

  useEffect(() => {
    if (!progress) return;
    if (!startRef.current) {
      startRef.current = Date.now();
      prevRef.current = { done: progress.done, t: Date.now() };
      return;
    }
    const now = Date.now();
    const dt = (now - prevRef.current.t) / 1000;
    const dd = progress.done - prevRef.current.done;
    if (dt >= 0.4 && dd > 0) {
      setRate(dd / dt);
      prevRef.current = { done: progress.done, t: now };
    }
  }, [progress]);

  // 让「已用时间 / 剩余时间」持续走动
  useEffect(() => {
    const timer = setInterval(() => forceTick((n) => n + 1), 500);
    return () => clearInterval(timer);
  }, []);

  const done = progress ? progress.done : 0;
  const total = progress ? progress.total : 0;
  const percent = progress ? progress.percent : 0;
  const elapsed = startRef.current ? (Date.now() - startRef.current) / 1000 : 0;
  const remaining = rate > 0 && total > done ? (total - done) / rate : null;

  return (
    <div className="zmodem-dialog" role="dialog" aria-label="ZMODEM 传输">
      <div className="zd-title">
        <span>{upload ? 'ZMODEM 上传' : 'ZMODEM 下载'}</span>
      </div>
      <div className="zd-body">
        <div className="zd-row">
          <span className="zd-label">当前文件</span>
          <span className="zd-value zd-file" title={progress ? progress.name : ''}>
            {(progress && progress.name) || (upload ? '等待选择文件…' : '等待接收…')}
          </span>
        </div>
        <div className="zd-row">
          <span className="zd-label">已传输</span>
          <span className="zd-value">
            {`${formatSize(done)}${total > 0 ? ` / ${formatSize(total)}` : ''}`}
          </span>
        </div>
        <div className="zd-row">
          <span className="zd-label">已用时间</span>
          <span className="zd-value">{formatDuration(elapsed)}</span>
        </div>
        <div className="zd-row">
          <span className="zd-label">传输速率</span>
          <span className="zd-value">{rate > 0 ? `${formatSize(rate)}/s` : '—'}</span>
        </div>
        <div className="zd-row">
          <span className="zd-label">剩余时间</span>
          <span className="zd-value">{remaining === null ? '—' : formatDuration(remaining)}</span>
        </div>
        <div className="zd-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
          <i style={{ width: `${percent}%` }} />
        </div>
        <div className="zd-foot">
          <span className="zd-percent">{`${percent}%`}</span>
          {upload && !progress && (
            <label className="zd-btn zd-pick">
              选择文件…
              <input
                type="file"
                className="zm-file-input"
                multiple
                onChange={(event) => {
                  const files = Array.from(event.target.files || []);
                  event.target.value = '';
                  if (typeof onFiles === 'function') onFiles(files);
                }}
              />
            </label>
          )}
          <button
            type="button"
            className="zd-btn zm-cancel"
            onClick={() => {
              if (typeof onCancel === 'function') onCancel();
            }}
          >
            取消
          </button>
        </div>
      </div>
    </div>
  );
}
