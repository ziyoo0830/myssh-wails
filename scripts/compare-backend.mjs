/**
 * 对比测试：Electron 版后端 vs Wails 版后端。
 *
 * 两边都跑同一个 SSH 会话，对比：
 *   1. 连接建立时间
 *   2. 初始输出内容
 *   3. 命令回显
 *   4. 缓冲区大小
 *   5. 错误处理
 *
 * Electron 版通过 HTTP/WebSocket 调，Wails 版通过 Go 测试调。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ELECTRON_DIR = 'D:/deepseek-harness/default-workspace/myssh';
const WAILS_DIR = 'D:/deepseek-harness/default-workspace/myssh-wails';
const NODE = 'C:/Users/Administrator/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe';

const results = [];

function log(section, msg) {
  console.log(`  ${msg}`);
}

/* ============ 读取测试凭据 ============ */

function loadSession() {
  const p = path.join(os.homedir(), 'AppData', 'Roaming', 'MySSH', 'data', 'sessions.json');
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  return data.sessions[0];
}

/* ============ Electron 版：通过 HTTP 测 ============ */

async function testElectron(session) {
  console.log('\n=== Electron 版 ===');

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(
    path.join(os.homedir(), 'AppData', 'Local', 'MySSH-app', 'MySSH.exe'),
    ['--no-sandbox'],
    {
      env: { ...env, MYSSH_TEST_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let stdout = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString();
  });
  child.stderr.on('data', (d) => {
    stdout += d.toString();
  });

  /* 等它打印监听端口 */
  const port = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 15000);
    const check = setInterval(() => {
      const m = stdout.match(/listening on (?:port )?(\d+)/i) || stdout.match(/http:\/\/[^:]+:(\d+)/);
      if (m) {
        clearInterval(check);
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    }, 200);
  });

  if (!port) {
    child.kill();
    return { error: '没找到监听端口', stdout: stdout.slice(0, 500) };
  }
  console.log(`  端口: ${port}`);

  /* 测 API */
  const out = { port };
  try {
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions`);
    const sessions = await res.json();
    out.sessionsMs = Date.now() - t0;
    out.sessionCount = (sessions.sessions || []).length;
    console.log(`  会话数: ${out.sessionCount}（${out.sessionsMs}ms）`);

    /* 建窗格（通过 WebSocket） */
    const { WebSocket } = await import(path.join(ELECTRON_DIR, 'node_modules', 'ws', 'index.js'));
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/pane`);
    await new Promise((r) => ws.once('open', r));

    const t1 = Date.now();
    const msgs = [];
    ws.on('message', (raw) => {
      try {
        msgs.push(JSON.parse(raw.toString()));
      } catch {}
    });

    ws.send(
      JSON.stringify({
        type: 'create',
        config: {
          host: session.host,
          port: session.port,
          username: session.username,
          auth: session.auth,
          term: session.term || 'xterm-256color',
        },
        cols: 120,
        rows: 40,
      })
    );

    /* 等连接 */
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 20000);
      const check = setInterval(() => {
        if (msgs.some((m) => m.type === 'shell-open' || (m.type === 'status' && m.state === 'connected'))) {
          clearInterval(check);
          clearTimeout(timer);
          resolve();
        }
      }, 100);
    });
    out.connectMs = Date.now() - t1;

    /* 等首批数据 */
    await new Promise((r) => setTimeout(r, 1500));
    const dataMsgs = msgs.filter((m) => m.type === 'data');
    out.initialChunks = dataMsgs.length;
    out.initialBytes = dataMsgs.reduce((n, m) => n + Buffer.from(m.b64 || '', 'base64').length, 0);
    console.log(`  连接耗时: ${out.connectMs}ms`);
    console.log(`  初始输出: ${out.initialChunks} 块 / ${out.initialBytes} 字节`);

    /* 执行命令 */
    msgs.length = 0;
    ws.send(JSON.stringify({ type: 'input', data: 'echo COMPARE_TEST_OK\r' }));
    await new Promise((r) => setTimeout(r, 2000));
    const text = msgs
      .filter((m) => m.type === 'data')
      .map((m) => Buffer.from(m.b64 || '', 'base64').toString('utf8'))
      .join('');
    out.commandOk = text.includes('COMPARE_TEST_OK');
    console.log(`  命令回显: ${out.commandOk ? '✓' : '✗'}`);

    /* 消息类型统计 */
    out.msgTypes = [...new Set(msgs.map((m) => m.type))].sort();

    ws.close();
  } catch (err) {
    out.error = err.message;
  }

  child.kill();
  await new Promise((r) => setTimeout(r, 1000));
  return out;
}

/* ============ Wails 版：通过 Go 测试测 ============ */

async function testWails(session) {
  console.log('\n=== Wails 版 ===');

  /* 写一个临时 Go 测试，输出 JSON */
  const goTest = `
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"myssh-wails/internal/ssh"
	"myssh-wails/internal/store"
)

func TestCompareWails(t *testing.T) {
	data := store.LoadSessions()
	if len(data.Sessions) == 0 {
		t.Skip("无会话")
	}
	s := data.Sessions[0]

	// 避免未使用导入
	_ = os.Getenv("")
	_ = json.Marshal

	out := map[string]interface{}{}

	// 读会话耗时
	t0 := time.Now()
	_ = store.LoadSessions()
	out["sessionsMs"] = time.Since(t0).Milliseconds()
	out["sessionCount"] = len(data.Sessions)

	m := ssh.NewManager(ssh.ManagerOptions{
		KnownHosts: ssh.NewFileKnownHosts(ssh.DefaultKnownHostsPath()),
	})
	defer m.CloseAll()

	var mu sync.Mutex
	var chunks int
	var bytes int64
	connected := make(chan struct{}, 1)
	ready := make(chan struct{}, 1)

	t1 := time.Now()
	_, err := m.OpenPane(ssh.PaneOptions{
		ID: "cmp",
		Config: ssh.Config{
			Host: s.Host, Port: s.Port.Int(), Username: s.Username,
			Auth: ssh.AuthConfig{Password: s.Auth.Password},
			Term: "xterm-256color", Cols: 120, Rows: 40,
			AcceptNewHostKey: true, Timeout: 20 * time.Second,
		},
		Reconnect: false,
		OnData: func(d ssh.PaneData) {
			mu.Lock()
			chunks++
			bytes += int64(len(d.Data))
			mu.Unlock()
			select { case ready <- struct{}{}: default: }
		},
		OnEvent: func(ev ssh.PaneEvent) {
			if string(ev.State) == "connected" {
				select { case connected <- struct{}{}: default: }
			}
		},
	})
	if err != nil {
		out["error"] = err.Error()
		b, _ := json.Marshal(out)
		fmt.Println("RESULT:" + string(b))
		return
	}
	out["connectMs"] = time.Since(t1).Milliseconds()

	select {
	case <-connected:
	case <-time.After(20 * time.Second):
	}

	time.Sleep(1500 * time.Millisecond)
	mu.Lock()
	out["initialChunks"] = chunks
	out["initialBytes"] = bytes
	mu.Unlock()

	// 执行命令
	mu.Lock(); chunks = 0; bytes = 0; mu.Unlock()
	pane := m.Get("cmp")
	if pane != nil {
		pane.Write([]byte("echo COMPARE_TEST_OK\\r"))
	}
	time.Sleep(2 * time.Second)
	hist, _ := m.ReadPane("cmp", 200)
	out["commandOk"] = strings.Contains(hist, "COMPARE_TEST_OK")

	b, _ := json.Marshal(out)
	fmt.Println("RESULT:" + string(b))
}
`;

  const tmpFile = path.join(WAILS_DIR, 'compare_tmp_test.go');
  fs.writeFileSync(tmpFile, goTest);

  try {
    const env = {
      ...process.env,
      PATH: `C:\\go\\bin;C:\\mingw64\\bin;${process.env.PATH}`,
      GOPATH: 'C:\\gopath',
      GOTOOLCHAIN: 'local',
      CGO_ENABLED: '1',
      CC: 'C:\\mingw64\\bin\\gcc.exe',
    };

    const result = await new Promise((resolve) => {
      const child = spawn('C:\\go\\bin\\go.exe', ['test', '-run', 'TestCompareWails', '-v', '-timeout', '60s', '.'], {
        cwd: WAILS_DIR,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.stderr.on('data', (d) => (out += d.toString()));
      child.on('close', () => resolve(out));
    });

    const m = result.match(/RESULT:(.+)/);
    if (m) return JSON.parse(m[1]);
    return { error: '没拿到结果', raw: result.slice(-800) };
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

/* ============ 主流程 ============ */

async function main() {
  console.log('=== MySSH 对比测试：Electron vs Wails ===');

  const session = loadSession();
  console.log(`\n测试目标: ${session.username}@${session.host}:${session.port}`);

  const electron = await testElectron(session);
  const wails = await testWails(session);

  console.log('\n=== 对比结果 ===\n');
  console.log('指标'.padEnd(20), 'Electron'.padEnd(18), 'Wails');
  console.log('-'.repeat(58));

  const rows = [
    ['会话读取', 'sessionsMs', 'ms'],
    ['会话数', 'sessionCount', ''],
    ['连接耗时', 'connectMs', 'ms'],
    ['初始输出块数', 'initialChunks', ''],
    ['初始输出字节', 'initialBytes', ''],
    ['命令回显', 'commandOk', ''],
  ];

  for (const [label, key, unit] of rows) {
    const e = electron[key];
    const w = wails[key];
    const fmt = (v) => (v === undefined || v === null ? '—' : typeof v === 'boolean' ? (v ? '✓' : '✗') : `${v}${unit}`);
    console.log(label.padEnd(20), fmt(e).padEnd(18), fmt(w));
  }

  console.log('\n=== 差异 ===');
  for (const [label, key] of rows) {
    const e = electron[key];
    const w = wails[key];
    if (typeof e === 'number' && typeof w === 'number') {
      const diff = Math.abs(e - w);
      if (diff > Math.max(e, w) * 0.3 && diff > 50) {
        console.log(`  ⚠ ${label}: ${e} vs ${w}（差 ${diff}）`);
      }
    } else if (e !== w) {
      console.log(`  ⚠ ${label}: ${e} vs ${w}`);
    }
  }

  if (electron.error) console.log(`  Electron 错误: ${electron.error}`);
  if (wails.error) console.log(`  Wails 错误: ${wails.error}`);
}

main().catch((e) => {
  console.error('测试失败:', e);
  process.exit(1);
});
