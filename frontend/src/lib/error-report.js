/**
 * 前端错误上报。
 *
 * windowsgui 模式下没有控制台，DevTools 也不好开，界面报错时信息就丢了。
 * 这里捕获全局异常和未处理的 Promise rejection，通过 LogFrontend 写到
 * %APPDATA%\MySSH\data\logs\frontend.log，排查时直接看文件。
 *
 * 同时把错误弹成 toast，让用户知道出了什么事。
 */

let installed = false;

function report(level, message, stack) {
  try {
    const app = window.go && window.go.main && window.go.main.App;
    if (app && typeof app.LogFrontend === 'function') {
      app.LogFrontend({ level, message, stack: stack || '' }).catch(() => {});
    }
  } catch {
    /* 上报失败不能影响主流程 */
  }
}

export function installErrorReporting() {
  if (typeof window === 'undefined' || installed) return;
  installed = true;

  // 未捕获的同步异常
  window.addEventListener('error', (event) => {
    const err = event.error;
    const msg = err && err.message ? err.message : String(event.message || 'unknown error');
    const stack = err && err.stack ? err.stack : `${event.filename || ''}:${event.lineno || 0}`;
    report('error', msg, stack);
  });

  // 未处理的 Promise rejection
  window.addEventListener('unhandledrejection', (event) => {
    const r = event.reason;
    const msg = r && r.message ? r.message : String(r || 'unhandled rejection');
    const stack = r && r.stack ? r.stack : '';
    report('error', 'unhandled: ' + msg, stack);
  });

  report('info', `前端已启动（${navigator.userAgent}）`, '');
}

/**
 * 手动上报一条，供业务代码在 catch 里用。
 */
export function logFrontend(level, message, err) {
  report(level || 'info', message, err && err.stack ? err.stack : String(err || ''));
}
