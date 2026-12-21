// Package main 是临时验证程序：读取真实 sessions.json，检查读写格式是否与 Electron 版一致。
// 验证完即可删除，不属于交付物。
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"myssh-wails/internal/store"
)

func must(err error) {
	if err != nil {
		fmt.Println("FAIL:", err)
		os.Exit(1)
	}
}

// guard 安全阀：确认数据目录确实被重定向到临时目录，绝不碰真实数据。
func guard(prefix string) {
	dir := store.DataDir()
	if !strings.HasPrefix(strings.ToLower(dir), strings.ToLower(prefix)) {
		fmt.Printf("ABORT: DataDir %q not redirected to %q\n", dir, prefix)
		os.Exit(2)
	}
}

func main() {
	realPath := `C:\Users\Administrator\AppData\Roaming\MySSH\data\sessions.json`
	original, err := os.ReadFile(realPath)
	must(err)

	tmp, err := os.MkdirTemp("", "myssh-store-verify-")
	must(err)
	defer os.RemoveAll(tmp)

	store.SetDataDir(tmp)
	guard(tmp)
	fmt.Println("data dir =", store.DataDir())

	// 1) 真实文件 → 读 → 写回，必须逐字节一致
	must(os.WriteFile(filepath.Join(tmp, "sessions.json"), original, 0o644))
	data := store.LoadSessions()
	fmt.Printf("loaded: folders=%d sessions=%d version=%d\n", len(data.Folders), len(data.Sessions), data.Version)
	for _, s := range data.Sessions {
		fmt.Printf("  id=%s name=%q host=%s port=%d user=%s auth=%s acceptNewHostKey=%v protocol=%q startCommand=%q\n",
			s.ID, s.Name, s.Host, s.Port.Int(), s.Username, s.Auth.Method, s.AcceptNewHostKey, s.Protocol, s.StartCommand)
	}
	_, err = store.SaveSessions(data)
	must(err)
	rewritten, err := os.ReadFile(filepath.Join(tmp, "sessions.json"))
	must(err)
	if string(rewritten) == string(original) {
		fmt.Printf("[OK] round-trip byte-identical with Electron output (%d bytes)\n", len(original))
	} else {
		fmt.Println("[DIFF] lengths:", len(original), len(rewritten))
		fmt.Println("--- original ---")
		fmt.Println(string(original))
		fmt.Println("--- rewritten ---")
		fmt.Println(string(rewritten))
	}

	// 2) 文件不存在 → 默认数据 + 自动落盘
	empty, err := os.MkdirTemp("", "myssh-store-empty-")
	must(err)
	defer os.RemoveAll(empty)
	store.SetDataDir(empty)
	guard(empty)
	def := store.LoadSessions()
	fmt.Printf("[missing-file] folders=%d sessions=%d\n", len(def.Folders), len(def.Sessions))
	rawDef, readErr := os.ReadFile(filepath.Join(empty, "sessions.json"))
	fmt.Printf("[missing-file] default written back=%v\n", readErr == nil)
	fmt.Println(string(rawDef))

	// 3) JSON 损坏 → 默认数据
	broken, err := os.MkdirTemp("", "myssh-store-broken-")
	must(err)
	defer os.RemoveAll(broken)
	store.SetDataDir(broken)
	guard(broken)
	must(os.WriteFile(filepath.Join(broken, "sessions.json"), []byte("{ this is not json "), 0o644))
	recovered := store.LoadSessions()
	fmt.Printf("[corrupt] folders=%d sessions=%d fallbackOK=%v\n", len(recovered.Folders), len(recovered.Sessions), len(recovered.Sessions) == 2)

	// 4) 字段类型错误 / 缺字段 → 逐条容错
	partial, err := os.MkdirTemp("", "myssh-store-partial-")
	must(err)
	defer os.RemoveAll(partial)
	store.SetDataDir(partial)
	guard(partial)
	must(os.WriteFile(filepath.Join(partial, "sessions.json"), []byte(`{
	  "version": "abc",
	  "folders": [ {"id":"f1"}, {"name":"no id"}, null, {"id":"f2","expanded":false}, {"id":"f3","expanded":"weird"} ],
	  "sessions": [
	    {"id":"s1","host":"h1","port":"2200","auth":null},
	    {"id":"s2","name":"","port":0,"fontSize":"18","scrollback":null,"logging":"oops","startCommand":"tmux attach x"},
	    {"name":"missing id"},
	    "not an object"
	  ]
	}`), 0o644))
	mixed := store.LoadSessions()
	fmt.Printf("[partial] folders=%d sessions=%d\n", len(mixed.Folders), len(mixed.Sessions))
	for _, s := range mixed.Sessions {
		fmt.Printf("   %s name=%q port=%d auth=%s fontSize=%d scrollback=%d start=%q\n",
			s.ID, s.Name, s.Port.Int(), s.Auth.Method, s.FontSize.Int(), s.Scrollback.Int(), s.StartCommand)
	}
	for _, f := range mixed.Folders {
		fmt.Printf("   folder %s name=%q expanded=%v\n", f.ID, f.Name, f.Expanded)
	}

	// 5) CRUD
	store.SetDataDir(empty)
	guard(empty)
	crud := store.LoadSessions()
	s := crud.UpsertSession(store.Session{Name: "新会话", Host: "10.0.0.1", Username: "root", Protocol: "ssh",
		Auth: store.Auth{Method: "publickey", KeyPath: `C:\id_ed25519`}})
	fmt.Printf("[crud] created id=%s protocol=%s\n", s.ID, s.Protocol)
	f := crud.UpsertFolder(store.NewFolder("生产环境", strPtr("folder_default")))
	fmt.Printf("[crud] folder id=%s expanded=%v\n", f.ID, f.Expanded)
	crud.MoveSession(s.ID, f.ID)
	dup, _ := crud.DuplicateSession(s.ID)
	fmt.Printf("[crud] duplicate name=%q\n", dup.Name)
	crud.ReorderSessions([]string{dup.ID, s.ID, "sess_demo"})
	crud.SetFolderExpanded(f.ID, false)
	_, err = store.SaveSessions(crud)
	must(err)
	rawCRUD, _ := os.ReadFile(filepath.Join(empty, "sessions.json"))
	fmt.Println("--- after CRUD ---")
	fmt.Println(string(rawCRUD))
	deleted := store.LoadSessions()
	ok := deleted.DeleteFolder(f.ID)
	x := deleted.FindSession(s.ID)
	fmt.Printf("[crud] deleteFolder=%v, moved session folderId=nil? %v\n", ok, x != nil && x.FolderID == nil)

	// 6) 设置
	store.SetDataDir(empty)
	guard(empty)
	st := store.DefaultSettings()
	lsVal, _ := store.SettingsToLocalStorageValue(st)
	fmt.Println("[settings] localStorage value:", lsVal)
	_, err = store.SaveSettings(st)
	must(err)
	patched, err := store.ApplySettingsPatch(json.RawMessage(`{"theme":"dark","fontSize":999,"dock":"bottom","scheme":"nope","paneLayout":{"type":"split","id":"split_a","direction":"row","children":[{"type":"leaf","paneId":"pane_1"}],"sizes":[100]},"customKey":{"a":1}}`))
	must(err)
	reloaded := store.LoadSettings()
	fmt.Printf("[settings] theme=%s fontSize=%d(clamped) dock=%s scheme=%s extras=%d paneLayout=%v unknownKeyKept=%v\n",
		reloaded.Theme, reloaded.FontSize.Int(), reloaded.Dock, reloaded.Scheme, len(reloaded.Extras),
		reloaded.PaneLayout != nil, reloaded.Extras["customKey"] != nil)
	fileRaw, _ := os.ReadFile(filepath.Join(empty, "settings.json"))
	fmt.Println("--- settings.json ---")
	fmt.Println(string(fileRaw))
	back, err := store.SettingsFromLocalStorageValue(lsVal)
	fmt.Printf("[settings] localStorage round-trip ok=%v theme=%s fontSize=%d\n", err == nil && back.Theme == "system", back.Theme, back.FontSize.Int())
	_ = patched

	// 7) 设置文件损坏
	must(os.WriteFile(filepath.Join(empty, "settings.json"), []byte("<<<garbage"), 0o644))
	fallback := store.LoadSettings()
	fmt.Printf("[settings] corrupt file → theme=%s fontSize=%d\n", fallback.Theme, fallback.FontSize.Int())

	fmt.Println("[paths]", store.SessionsPath(), "|", store.SettingsPath(), "|", store.LogsPath())
	fmt.Println("ALL CHECKS DONE")
}

func strPtr(s string) *string { return &s }
