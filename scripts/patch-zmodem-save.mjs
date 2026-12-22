/**
 * 在 sendZmodemFiles 之前插入 saveZmodemFile 方法。
 *
 * 用 Go 的保存对话框替代 zmodem.js 的 save_to_disk：
 * 后者会触发 WebView2 下载，默认目录 Downloads 无写权限。
 */
import fs from 'node:fs';

const FILE = 'frontend/src/lib/terminal.js';
let src = fs.readFileSync(FILE, 'utf8');

if (src.includes('saveZmodemFile(details')) {
  console.log('已打过补丁，跳过');
  process.exit(0);
}

const ANCHOR = /(\n  sendZmodemFiles\(files\) \{)/;
if (!ANCHOR.test(src)) {
  console.error('找不到锚点');
  process.exit(1);
}

const METHOD = `
  /*
   * 保存 ZMODEM 接收到的文件。
   *
   * 走 Go 的 SaveFileForZmodem：对话框和写文件都由主进程做，
   * 权限跟着 MySSH 进程走。不用 Z.Browser.save_to_disk ——
   * 那会触发 WebView2 内置下载，Windows 弹的系统「另存为」框
   * 默认落在 Downloads，而 WebView2 下载进程对那里只读，
   * 报「你没有权限在此位置保存文件」。
   */
  async saveZmodemFile(details, chunks, payloads) {
    const name = (details && details.name) || 'download.bin';
    const app = typeof window !== 'undefined' && window.go && window.go.main && window.go.main.App;
    if (!app || typeof app.SaveFileForZmodem !== 'function') {
      this._notify('保存不可用（后端未就绪）');
      return;
    }

    /*
     * 把收到的数据拼成 base64 分块。
     * 用 chunks（我们自己在 on_input 里攒的）优先，
     * 没有就退回 zmodem.js 给的 payloads。
     */
    const parts = Array.isArray(chunks) && chunks.length ? chunks : payloads || [];
    const b64Chunks = [];
    for (const p of parts) {
      if (!p) continue;
      let u8;
      if (p instanceof Uint8Array) u8 = p;
      else if (Array.isArray(p)) u8 = Uint8Array.from(p);
      else continue;
      // 每块单独转 base64，后端按顺序解码拼接
      let bin = '';
      for (let i = 0; i < u8.length; i += 1) bin += String.fromCharCode(u8[i]);
      b64Chunks.push(btoa(bin));
    }

    try {
      const res = await app.SaveFileForZmodem({ name, chunks: b64Chunks });
      if (!res || !res.ok) {
        if (res && res.canceled) {
          this._notify('已取消保存');
        } else {
          this._notify('保存失败');
        }
        return;
      }
      this._notify(\`已保存 \${name} → \${res.path}（\${res.bytes} 字节）\`);
    } catch (err) {
      this._notify('保存失败：' + (err && err.message ? err.message : err));
    }
  }
`;

src = src.replace(ANCHOR, METHOD + '$1');
fs.writeFileSync(FILE, src);
console.log('已插入 saveZmodemFile');
