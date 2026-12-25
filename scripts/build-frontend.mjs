/**
 * 用 esbuild 打包 Wails 前端。
 *
 * 这台机器上没有 npm，所以借用 myssh 项目里的 esbuild。
 * 有 npm 的环境改成 `import { build } from 'esbuild'` 即可。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * esbuild 解析顺序：
 *   1. ESBUILD_PATH 环境变量（跨机器/特殊布局时手动指定）
 *   2. 项目自己的 frontend/node_modules（npm install 后即有）
 *   3. 老的 Windows 绝对路径（历史遗留，仅在该机可用）
 *
 * 之前只写死第 3 项，Linux 上直接 ERR_MODULE_NOT_FOUND，
 * 结果前端改了源码却打不出新包 —— exe 里嵌的一直是旧 main.js。
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fe = path.join(root, 'frontend');

function resolveEsbuild() {
  const candidates = [
    process.env.ESBUILD_PATH,
    path.join(fe, 'node_modules/esbuild/lib/main.js'),
    'D:/deepseek-harness/default-workspace/myssh/node_modules/esbuild/lib/main.js',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    '找不到 esbuild，试过:\n  ' + candidates.join('\n  ') +
    '\n先在 frontend/ 里跑 npm install，或设 ESBUILD_PATH'
  );
}

const ESBUILD_PATH = resolveEsbuild();
const { build } = await import(`file://${ESBUILD_PATH}`);

const out = path.join(fe, 'dist');

fs.mkdirSync(out, { recursive: true });

console.log('[wails-frontend] 打包中…');

await build({
  entryPoints: [path.join(fe, 'src', 'main.jsx')],
  bundle: true,
  outfile: path.join(out, 'main.js'),
  format: 'esm',
  platform: 'browser',
  target: ['chrome110'],
  jsx: 'automatic',
  minify: true,
  sourcemap: false,
  logLevel: 'warning',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  loader: {
    '.js': 'jsx',
    '.jsx': 'jsx',
  },
  // Wails 的绑定是全局注入的，不需要打包
  external: [],
});

/* 复制 HTML 并修正资源路径 */
const html = fs.readFileSync(path.join(fe, 'index.html'), 'utf8');
const fixed = html
  .replace('src="/src/main.jsx"', 'src="./main.js"')
  .replace(/href="\/node_modules\/@xterm\/xterm\/css\/xterm\.css"/, 'href="./xterm.css"');
fs.writeFileSync(path.join(out, 'index.html'), fixed);

/* xterm 的 CSS 单独拷出来 */
const xtermCss = path.join(fe, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css');
if (fs.existsSync(xtermCss)) {
  fs.copyFileSync(xtermCss, path.join(out, 'xterm.css'));
}

/*
 * zmodem.js：sz / rz 文件传输依赖它。
 *
 * 它是 UMD 格式的预编译包，末尾有 `window.Zmodem = r`，
 * 必须用普通 <script> 加载（不能打进 ESM bundle），
 * 否则 terminal.js 里的 `window.Zmodem` 是 undefined，
 * installZmodem() 会直接 return，sz/rz 完全失效。
 */
const zmodemJs = path.join(fe, 'zmodem.js');
if (fs.existsSync(zmodemJs)) {
  fs.copyFileSync(zmodemJs, path.join(out, 'zmodem.js'));
  console.log('[wails-frontend] 已复制 zmodem.js（sz/rz 支持）');
} else {
  console.warn('[wails-frontend] 警告：缺 frontend/zmodem.js，sz/rz 将不可用');
}

const total = fs
  .readdirSync(out, { recursive: true })
  .filter((f) => typeof f === 'string' && (f.endsWith('.js') || f.endsWith('.css') || f.endsWith('.html')))
  .reduce((sum, f) => {
    const p = path.join(out, f);
    return fs.existsSync(p) && fs.statSync(p).isFile() ? sum + fs.statSync(p).size : sum;
  }, 0);

console.log(`[wails-frontend] 完成: ${path.relative(root, out)}  共 ${(total / 1024).toFixed(0)} KB`);
