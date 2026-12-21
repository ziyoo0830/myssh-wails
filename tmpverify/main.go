package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"myssh-wails/internal/store"
)

func must(err error) {
	if err != nil {
		fmt.Println("FAIL:", err)
		os.Exit(1)
	}
}

// 安全阀：任何写操作前确认数据目录确实被重定向到了临时目录，
// 绝不允许碰到 %APPDATA%\MySSH\data 里的真实数据。
func guard(prefix string) {
	dir := store.DataDir()
	if len(dir) < len(prefix) || dir[:len(prefix)] != prefix {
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

	// 1) 把真实文件放进去，读出来再写回，必须逐字节一致
	must(os.WriteFile(filepath.Join(tmp, "sessions.json"), original, 0o644))
	data := store.LoadSessions()
	fmt.Printf("loaded: folders=%d sessions=%d version=%d\n", len(data.Folders), len(data.Sessions), data.Version)
	for _, s := range data.Sessions {
		fmt.Printf("  session id=%s name=%q host=%s port=%d user=%s auth=%s pwd=%q key=%q acceptNewHostKey=%v startCommand=%q protocol=%q\n",
			s.ID, s.Name, s.Host, s.Port.Int(), s.Username, s.Auth.Method, s.Auth.Password, s.Auth.KeyPath, s.AcceptNewHostKey, s.StartCommand, s.Protocol)
	}
	saved, err := store.SaveSessions(data)
	must(err)
	_ = saved
	rewritten, err := os.ReadFile(filepath.Join(tmp, "sessions.json"))
	must(err)
	if string(rewritten) == string(original) {
		fmt.Println("[OK] round-trip byte-identical with Node output (", len(original), "bytes )")
	} else {
		fmt.Println("[DIFF] not identical; lengths:", len(original), len(rewritten))
		fmt.Println("--- original ---")
		fmt.Println(string(original))
		fmt.Println("--- rewritten ---")
		fmt.Println(string(rewritten))
	}

	// 2) 文件不存在 -> 默认数据 + 自动落盘
	empty, err := os.MkdirTemp("", "myssh-store-empty-")
	must(err)
	defer os.RemoveAll(empty)
	store.SetDataDir(empty)
	guard(empty)
	def := store.LoadSessions()
	fmt.Printf("[missing-file] folders=%d sessions=%d\n", len(def.Folders), len(def.Sessions))
	if _, err := os.Stat(filepath.Join(empty, "sessions.json")); err == nil {
		fmt.Println("[OK] default sessions.json written back")
	} else {
		fmt.Println("[FAIL] default file not written:", err)
	}
	rawDef, _ := os.ReadFile(filepath.Join(empty, "sessions.json"))
	fmt.Println("--- default file ---")
	fmt.Println(string(rawDef))

	// 3) JSON 损坏 -> 默认数据
	broken, err := os.MkdirTemp("", "myssh-store-broken-")
	must(err)
	defer os.RemoveAll(broken)
	store.SetDataDir(broken)
	guard(broken)
	must(os.WriteFile(filepath.Join(broken, "sessions.json"), []byte("{ this is not json "), 0o644))
	recovered := store.LoadSessions()
	fmt.Printf("[corrupt] folders=%d sessions=%d (fallback ok=%v)\n", len(recovered.Folders), len(recovered.Sessions), len(recovered.Sessions) == 2)

	// 4) 部分字段类型错误/缺字段 -> 逐条容错
	partial, err := os.MkdirTemp("", "myssh-store-partial-")
	must(err)
	defer os.RemoveAll(partial)
	store.SetDataDir(partial)
	guard(partial)
	must(os.WriteFile(filepath.Join(partial, "sessions.json"), []byte(`{
	  "version": "abc",
	  "folders": [ {"id":"f1"}, {"name":"no id"}, null ],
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
	fmt.Printf("   folder0 name=%q expanded=%v parent=%v\n", mixed.Folders[0].Name, mixed.Folders[0].Expanded, mixed.Folders[0].ParentID)

	// 5) CRUD
	store.SetDataDir(empty)
	guard(empty)
	crud := store.LoadSessions()
	s := crud.UpsertSession(store.Session{Name: "新会话", Host: "10.0.0.1", Username: "root", Protocol: "ssh", Auth: store.Auth{Method: "publickey", KeyPath: `C:\id_ed25519`}})
	fmt.Printf("[crud] created id=%s protocol=%s\n", s.ID, s.Protocol)
	f := crud.UpsertFolder(store.Folder{Name: "生产环境", ParentID: strPtr("folder_default")})
	fmt.Printf("[crud] folder id=%s parent=%v\n", f.ID, *f.ParentID)
	crud.MoveSession(s.ID, f.ID)
	dup, _ := crud.DuplicateSession(s.ID)
	fmt.Printf("[crud] duplicate name=%q\n", dup.Name)
	crud.ReorderSessions([]string{dup.ID, s.ID, "sess_demo"})
	if _, err := store.SaveSessions(crud); err != nil {
		fmt.Println("FAIL save:", err)
	}
	rawCRUD, _ := os.ReadFile(filepath.Join(empty, "sessions.json"))
	fmt.Println("--- after CRUD ---")
	fmt.Println(string(rawCRUD))
	deleted := store.LoadSessions()
	ok := deleted.DeleteFolder(f.ID)
	fmt.Printf("[crud] deleteFolder=%v, session folderId now nil=%v\n", ok, func() bool {
		x := deleted.FindSession(s.ID)
		return x != nil && x.FolderID == nil
	}())

	// 6) 设置
	store.SetDataDir(empty)
	guard(empty)
	st := store.DefaultSettings()
	fmt.Println("--- default settings ---")
	stRaw, _ := json.MarshalIndent(st, "", "  ")
	fmt.Println(string(stRaw))
	lsVal, _ := store.SettingsToLocalStorageValue(st)
	fmt.Println("[localStorage value]", lsVal)
	if _, err := store.SaveSettings(st); err != nil {
		fmt.Println("FAIL settings save:", err)
	}
	patched, err := store.ApplySettingsPatch(json.RawMessage(`{"theme":"dark","fontSize":999,"dock":"bottom","scheme":"nope","paneLayout":{"type":"split","id":"split_a","direction":"row","children":[{"type":"leaf","paneId":"pane_1"}],"sizes":[100]},"customKey":{"a":1}}`))
	if err != nil {
		fmt.Println("FAIL patch:", err)
	}
	patchedRaw, _ := json.MarshalIndent(patched, "", "  ")
	fmt.Println("--- patched settings ---")
	fmt.Println(string(patchedRaw))
	reloaded := store.LoadSettings()
	fmt.Printf("[settings] theme=%s fontSize=%d dock=%s scheme=%s extras=%d paneLayout=%v lastSession=%q\n",
		reloaded.Theme, reloaded.FontSize.Int(), reloaded.Dock, reloaded.Scheme, len(reloaded.Extras), reloaded.PaneLayout != nil, reloaded.LastSessionID)
	// 未知字段是否被保留
	_, hasCustom := reloaded.Extras["customKey"]
	fmt.Printf("[settings] unknown key preserved=%v\n", hasCustom)
	fileRaw, _ := os.ReadFile(filepath.Join(empty, "settings.json"))
	fmt.Println("--- settings.json on disk ---")
	fmt.Println(string(fileRaw))
	// localStorage 互通
	back, err := store.SettingsFromLocalStorageValue(lsVal)
	fmt.Printf("[settings] localStorage round-trip ok=%v theme=%s fontSize=%d\n", err == nil && back.Theme == "system", back.Theme, back.FontSize.Int())

	// 7) 损坏的设置文件
	must(os.WriteFile(filepath.Join(empty, "settings.json"), []byte("<<<garbage"), 0o644))
	fmt.Printf("[settings] corrupt file -> theme=%s fontSize=%d\n", store.LoadSettings().Theme, store.LoadSettings().FontSize.Int())

	// 8) 路径
	fmt.Println("[paths]", store.SessionsPath(), "|", store.SettingsPath(), "|", store.KnownHostsPath(), "|", store.LogsPath())
	fmt.Println("ALL CHECKS DONE")
}

func strPtr(s string) *string { return &s }
