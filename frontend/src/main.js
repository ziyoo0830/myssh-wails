import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import {
  Connect,
  Disconnect,
  Write,
  Resize,
} from './wailsjs/go/main/App.js';
import { EventsOn } from './wailsjs/runtime/runtime.js';

const term = new Terminal({
  cursorBlink: true,
  fontSize: 14,
  fontFamily: '"JetBrains Mono", "Cascadia Mono", Consolas, monospace',
  theme: {
    background: '#1b1e24',
    foreground: '#e6e6e6',
    cursor: '#4a9eff',
  },
  // 和 Electron 版保持一致的回滚行数，便于公平对比内存
  scrollback: 3500,
  allowProposedApi: true,
});

const fit = new FitAddon();
term.loadAddon(fit);

const wrap = document.getElementById('term-wrap');
term.open(wrap);
fit.fit();

const $ = (id) => document.getElementById(id);
const setStatus = (text) => {
  $('status').textContent = text;
};

/* 窗口大小变化时重新适配 */
const refit = () => {
  try {
    fit.fit();
  } catch {
    /* ignore */
  }
};
window.addEventListener('resize', refit);
new ResizeObserver(refit).observe(wrap);

/* 后端推来的终端输出 */
EventsOn('terminal-data', (payload) => {
  try {
    const { b64 } = JSON.parse(payload);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    term.write(bytes);
  } catch (err) {
    console.error('解码失败', err);
  }
});

EventsOn('terminal-closed', () => {
  setStatus('连接已断开');
  $('connect').disabled = false;
  $('disconnect').disabled = true;
});

/* 用户输入 → 后端 */
term.onData((data) => {
  Write(data).catch(() => {});
});

/* 终端尺寸变化 → 通知后端 */
term.onResize(({ cols, rows }) => {
  Resize(cols, rows).catch(() => {});
});

/* 连接 */
$('connect').addEventListener('click', async () => {
  const host = $('host').value.trim();
  const port = Number($('port').value) || 22;
  const user = $('user').value.trim();
  const pass = $('pass').value;

  if (!host || !user) {
    setStatus('请填写主机和用户名');
    return;
  }

  $('connect').disabled = true;
  setStatus('连接中…');
  term.reset();

  try {
    await Connect(host, port, user, pass);
    setStatus(`已连接 ${user}@${host}`);
    $('disconnect').disabled = false;
    refit();
    term.focus();
  } catch (err) {
    setStatus(`连接失败：${err}`);
    $('connect').disabled = false;
  }
});

/* 断开 */
$('disconnect').addEventListener('click', async () => {
  await Disconnect();
  setStatus('已断开');
  $('connect').disabled = false;
  $('disconnect').disabled = true;
});

term.focus();
setStatus('未连接');
