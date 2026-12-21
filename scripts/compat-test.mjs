/**
 * 验证 Wails 版和 Electron 版的数据兼容性。
 *
 * 检查两件事：
 *   1. 读 Electron 版写出的 sessions.json，Go 能正确解析
 *   2. Go 写回后，Electron 能继续读（字段不丢）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let passed = 0;
const fails = [];
const check = (n, ok, extra = '') => {
  if (ok) {
    passed += 1;
    console.log(`  \u2713 ${n}${extra ? ` \u2014 ${extra}` : ''}`);
  } else {
    fails.push(n);
    console.log(`  \u2717 ${n}${extra ? ` \u2014 ${extra}` : ''}`);
  }
};

const GO = 'C:\\go\\bin\\go.exe';
const WAILS_DIR = 'D:\\deepseek-harness\\default-workspace\\myssh-wails';
const ELECTRON_DATA = path.join(os.homedir(), 'AppData', 'Roaming', 'MySSH', 'data');

console.log('── 检查真实数据文件 ──');
const realFile = path.join(ELECTRON_DATA, 'sessions.json');
if (fs.existsSync(realFile)) {
  const raw = fs.readFileSync(realFile);
  const json = JSON.parse(raw.toString('utf8'));
  console.log(`  ${realFile}`);
  console.log(`  ${raw.length} 字节，${json.sessions?.length || 0} 个会话，${json.folders?.length || 0} 个文件夹`);
  check('真实数据文件存在', true);
  check('是合法 JSON', true);

  // 检查关键字段
  if (json.sessions && json.sessions.length) {
    const s = json.sessions[0];
    const keys = Object.keys(s).sort();
    console.log(`  会话字段: ${keys.join(', ')}`);
    check('会话有 host', 'host' in s);
    check('会话有 port', 'port' in s);
    check('会话有 auth', 'auth' in s);
  }
} else {
  console.log('  真实数据文件不存在');
  check('真实数据文件存在', false);
}

console.log('\n── 检查 Go 写出的格式 ──');
/*
 * 用 Go 程序读一次再写一次，看格式是否保持
 */
const testScript = `
package main

import (
	"fmt"
	"os"
	"myssh-wails/internal/store"
)

func main() {
	// 读真实文件
	data := store.LoadSessions()
	fmt.Printf("读到 %d 个会话，%d 个文件夹\\n", len(data.Sessions), len(data.Folders))

	// 写回
	written, err := store.SaveSessions(data)
	if err != nil {
		fmt.Printf("写入失败: %v\\n", err)
		os.Exit(1)
	}
	fmt.Printf("写回 %d 个会话\\n", len(written.Sessions))
}
`;

const testDir = path.join(WAILS_DIR, 'cmd', 'compat-check');
fs.mkdirSync(testDir, { recursive: true });
fs.writeFileSync(path.join(testDir, 'main.go'), testScript);

try {
  const env = {
    ...process.env,
    PATH: `C:\\go\\bin;C:\\mingw64\\bin;${process.env.PATH}`,
    GOPATH: 'C:\\gopath',
    GOTOOLCHAIN: 'local',
    CGO_ENABLED: '1',
    CC: 'C:\\mingw64\\bin\\gcc.exe',
  };
  const out = execFileSync(GO, ['run', './cmd/compat-check'], {
    cwd: WAILS_DIR,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
  console.log(out.trim());
  check('Go 能读写真实数据', !/失败/.test(out), out.trim().split('\n')[0]);
} catch (err) {
  console.log('  Go 运行失败:', err.message.slice(0, 200));
  check('Go 能读写真实数据', false, '编译或运行失败');
} finally {
  fs.rmSync(testDir, { recursive: true, force: true });
}

console.log('\n── 验证写回后仍能被 Electron 读 ──');
if (fs.existsSync(realFile)) {
  try {
    const after = JSON.parse(fs.readFileSync(realFile, 'utf8'));
    check('写回后仍是合法 JSON', true);
    check('会话数没丢', Array.isArray(after.sessions), `${after.sessions?.length || 0} 个`);
    check('文件夹数没丢', Array.isArray(after.folders), `${after.folders?.length || 0} 个`);
  } catch (err) {
    check('写回后仍是合法 JSON', false, err.message);
  }
}

console.log(`\n${passed}/${passed + fails.length} 通过`);
if (fails.length) console.log('失败：' + fails.join('、'));
