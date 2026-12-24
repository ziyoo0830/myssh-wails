package store

// sessions.go —— 会话与文件夹树的持久化（对应 Electron 版的 server/store.js）
//
// # 数据格式（必须和 Electron 版逐字节兼容）
//
// 顶层固定是 { version, folders, sessions }，version 恒为 1：
//
//	{
//	  "version": 1,
//	  "folders": [
//	    { "id": "folder_default", "name": "默认会话", "parentId": null, "expanded": true }
//	  ],
//	  "sessions": [
//	    {
//	      "id": "sess_xxx",
//	      "name": "y3138@192.168.18.128",
//	      "folderId": null,
//	      "host": "192.168.18.128",
//	      "port": 22,
//	      "username": "y3138",
//	      "auth": {
//	        "method": "password",
//	        "password": "",
//	        "keyPath": "",
//	        "privateKey": "",
//	        "passphrase": ""
//	      },
//	      "term": "xterm-256color",
//	      "fontSize": 14,
//	      "fontFamily": "Consolas",
//	      "colorScheme": "traditional",
//	      "scrollback": 5000,
//	      "logging": { "enabled": false },
//	      "acceptNewHostKey": true
//	    }
//	  ]
//	}
//
// 输出细节与 JSON.stringify(value, null, 2) 完全一致：
//   - 两空格缩进；
//   - 不转义 < > &（Go 默认会转成 \u003c，这里用 SetEscapeHTML(false) 关掉）；
//   - 文件结尾不带换行；
//   - 空数组写成 []，空指针写成 null。
//
// 读取非常宽容：文件不存在、JSON 语法坏了、单个字段类型不对，都不会 panic，
// 而是退回默认值（必要时把默认值写回磁盘），保证程序一定能起来。
//
// 写入是原子的：先写同目录下的 <file>.<pid>.tmp，再 rename 覆盖，
// 中途崩溃最多留下一个 .tmp，不会把 sessions.json 写坏。

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/user"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

// Auth 是会话的认证配置，对应 JS 里的 s.auth。
// method 可选值：password / publickey / keyboard-interactive / agent / auto。
type Auth struct {
	Method     string `json:"method"`
	Password   string `json:"password"`
	KeyPath    string `json:"keyPath"`
	PrivateKey string `json:"privateKey"`
	Passphrase string `json:"passphrase"`
}

// Logging 是会话日志开关。
type Logging struct {
	Enabled bool `json:"enabled"`
}

// Folder 是会话树上的一个文件夹，parentId 为 null 表示根节点。
type Folder struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	ParentID *string `json:"parentId"`
	// Expanded 是界面上的展开状态。
	// 读文件时规则和 Node 版一致：只有显式写成 false 才是收起，
	// 字段缺失 / 为 null / 类型不对一律按展开处理（见 UnmarshalJSON）。
	Expanded bool `json:"expanded"`
}

// UnmarshalJSON 宽容地读取文件夹，并实现 Node 版 `f.expanded !== false` 的语义。
func (f *Folder) UnmarshalJSON(b []byte) error {
	var r struct {
		ID       *flexString     `json:"id"`
		Name     *flexString     `json:"name"`
		ParentID *flexString     `json:"parentId"`
		Expanded json.RawMessage `json:"expanded"`
	}
	if err := json.Unmarshal(b, &r); err != nil {
		return err
	}
	f.ID, f.Name, f.ParentID, f.Expanded = "", "", nil, true
	if r.ID != nil {
		f.ID = strings.TrimSpace(string(*r.ID))
	}
	if r.Name != nil {
		f.Name = string(*r.Name)
	}
	if r.ParentID != nil && *r.ParentID != "" {
		f.ParentID = strPtr(string(*r.ParentID))
	}
	// 只有明确的 false（或等价的假值）才算收起
	if expanded := bytes.TrimSpace(r.Expanded); len(expanded) > 0 && !truthy(expanded) {
		f.Expanded = false
	}
	return nil
}

// NewFolder 新建一个默认展开的文件夹，parentID 传 nil 表示根目录。
func NewFolder(name string, parentID *string) Folder {
	return Folder{Name: name, ParentID: parentID, Expanded: true}
}

// Session 是一条 SSH 会话配置。
type Session struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	FolderID *string `json:"folderId"`

	// Protocol 是 Wails 版新增的协议类型（ssh / sftp / telnet …）。
	// Electron 版不认识这个字段（保存时会被丢弃），
	// 所以这里用 omitempty：为空时不写进 JSON，保证老数据读出来再写回完全不变。
	Protocol string `json:"protocol,omitempty"`

	Host     string `json:"host"`
	Port     Num    `json:"port"`
	Username string `json:"username"`
	Auth     Auth   `json:"auth"`

	Term        string `json:"term"`
	FontSize    Num    `json:"fontSize"`
	FontFamily  string `json:"fontFamily"`
	ColorScheme string `json:"colorScheme"`
	/*
	 * TuiScheme 是这个会话在 TUI 主题下的终端配色
	 * （green / amber / cyan / gray / macos）。
	 *
	 * 为什么不和 ColorScheme 合并成一个字段：
	 *   ColorScheme 是终端调色板（Traditional / Monokai 等），
	 *   和界面主题无关，任何主题下都生效；
	 *   TuiScheme 只在 TUI 主题下有意义，且和界面配色对应。
	 *   混在一起会出现"切回深色主题后终端还是琥珀色"的怪现象。
	 *
	 * omitempty：老会话没有这个字段时写回不产生多余字段。
	 */
	TuiScheme  string `json:"tuiScheme,omitempty"`
	Scrollback Num    `json:"scrollback"`

	Logging          Logging `json:"logging"`
	AcceptNewHostKey bool    `json:"acceptNewHostKey"`

	// StartCommand 是保活会话的启动命令（例如 tmux attach hermes-x）。
	// 只有非空时才出现在 JSON 里，和 Node 版的 `...(s.startCommand ? {...} : {})` 一致。
	StartCommand string `json:"startCommand,omitempty"`
}

// Data 是 sessions.json 的完整内容。
type Data struct {
	Version  Num       `json:"version"`
	Folders  []Folder  `json:"folders"`
	Sessions []Session `json:"sessions"`
}

// ---------------------------------------------------------------------------
// 容错 JSON 基础类型
// ---------------------------------------------------------------------------

// Num 是「按 JS Number() 语义解析、按整数输出」的数字类型。
// 它接受 22、22.9、"22"、null 等写法（Node 版用的是 Number(x) || 默认值），
// 输出时永远是一个不带小数点的整数，和原版 JSON.stringify 的结果一致。
type Num int

// UnmarshalJSON 宽容地把任意 JSON 值读成整数，解析不了就记 0（交给 normalize 填默认值）。
func (n *Num) UnmarshalJSON(b []byte) error {
	*n = 0
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" {
		return nil
	}
	if s[0] == '"' {
		var text string
		if err := json.Unmarshal(b, &text); err != nil {
			return nil // 容错：坏字符串当 0
		}
		s = strings.TrimSpace(text)
		if s == "" {
			return nil
		}
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil // 容错：NaN / 非法值当 0
	}
	// 防止极端值溢出 int
	if f > float64(math.MaxInt32) {
		f = float64(math.MaxInt32)
	}
	if f < float64(math.MinInt32) {
		f = float64(math.MinInt32)
	}
	*n = Num(math.Round(f))
	return nil
}

// MarshalJSON 保证数字总以整数形式写出（14，而不是 14.0）。
func (n Num) MarshalJSON() ([]byte, error) {
	return []byte(strconv.Itoa(int(n))), nil
}

// Int 返回普通 int，方便直接当端口/字号用。
func (n Num) Int() int { return int(n) }

// flexString 按 JS String(x) 的语义接受字符串、数字、布尔，
// 遇到对象/数组/null 时退化成空串，避免整个文件解析失败。
type flexString string

// UnmarshalJSON 宽容地读取一个字符串。
func (s *flexString) UnmarshalJSON(b []byte) error {
	*s = ""
	t := bytes.TrimSpace(b)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return nil
	}
	if t[0] == '"' {
		var text string
		if err := json.Unmarshal(t, &text); err != nil {
			return nil
		}
		*s = flexString(text)
		return nil
	}
	if t[0] == '{' || t[0] == '[' {
		return nil // 对象/数组没有合理的字符串形式
	}
	*s = flexString(string(t)) // 数字、true/false 直接取字面量
	return nil
}

// strFromRaw 从 RawMessage 取字符串，取不到时返回默认值。
func strFromRaw(raw json.RawMessage, def string) string {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return def
	}
	var s flexString
	if err := s.UnmarshalJSON(t); err != nil {
		return def
	}
	return string(s)
}

// truthy 模拟 JS 的真值判断（!!x），用于 logging.enabled、acceptNewHostKey 这类布尔字段。
func truthy(raw json.RawMessage) bool {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 {
		return false
	}
	switch string(t) {
	case "null", "false", "0", `""`, "0.0", "-0":
		return false
	}
	if t[0] == '"' {
		var s string
		if err := json.Unmarshal(t, &s); err != nil {
			return false
		}
		return s != ""
	}
	if t[0] == '{' || t[0] == '[' {
		return true // JS 里对象/数组都是真值
	}
	return true
}

// boolFromRaw 读取布尔字段（缺省或类型不对时用 def）。
func boolFromRaw(raw json.RawMessage, def bool) bool {
	if len(bytes.TrimSpace(raw)) == 0 {
		return def
	}
	return truthy(raw)
}

// ---------------------------------------------------------------------------
// 默认数据
// ---------------------------------------------------------------------------

// defaultUser 复刻 Node 版的 process.env.USERNAME || os.userInfo().username || 'root'。
func defaultUser() string {
	if name := strings.TrimSpace(os.Getenv("USERNAME")); name != "" {
		return name
	}
	if u, err := user.Current(); err == nil && u.Username != "" {
		// Windows 上可能是 DOMAIN\user，取最后一段
		if i := strings.LastIndexAny(u.Username, `\/`); i >= 0 && i+1 < len(u.Username) {
			return u.Username[i+1:]
		}
		return u.Username
	}
	return "root"
}

// DefaultData 返回首次启动（或数据损坏）时使用的默认会话，和 Node 版 defaultSessions() 一致。
func DefaultData() Data {
	name := defaultUser()
	return Data{
		Version: 1,
		Folders: []Folder{
			{ID: "folder_default", Name: "默认会话", ParentID: nil, Expanded: true},
			{ID: "folder_demo", Name: "演示", ParentID: nil, Expanded: true},
		},
		Sessions: []Session{
			{
				ID:          "sess_demo",
				Name:        "Demo Shell (localhost:2222)",
				FolderID:    strPtr("folder_demo"),
				Host:        "127.0.0.1",
				Port:        2222,
				Username:    "demo",
				Auth:        Auth{Method: "password", Password: "demo"},
				Term:        "xterm-256color",
				FontSize:    14,
				FontFamily:  "Consolas",
				ColorScheme: "classic",
				Scrollback:  5000,
				Logging:     Logging{Enabled: false},
			},
			{
				ID:          "sess_local",
				Name:        fmt.Sprintf("本机 SSH (%s@localhost)", name),
				FolderID:    strPtr("folder_default"),
				Host:        "127.0.0.1",
				Port:        22,
				Username:    name,
				Auth:        Auth{Method: "password"},
				Term:        "xterm-256color",
				FontSize:    14,
				FontFamily:  "Consolas",
				ColorScheme: "traditional",
				Scrollback:  5000,
				Logging:     Logging{Enabled: false},
			},
		},
	}
}

// ---------------------------------------------------------------------------
// 规范化（对应 store.js 的 normalizeSessions）
// ---------------------------------------------------------------------------

var authMethods = map[string]bool{
	"password":             true,
	"publickey":            true,
	"keyboard-interactive": true,
	"agent":                true,
	"auto":                 true,
}

// normalizeAuth 补全认证方式的默认值。
func normalizeAuth(a Auth) Auth {
	if !authMethods[a.Method] {
		a.Method = "password"
	}
	return a
}

// normalizeSession 按 Node 版规则补齐字段，保证写出的 JSON 字段齐全。
func normalizeSession(s Session) Session {
	if s.Name == "" {
		s.Name = s.Host
	}
	if s.Name == "" {
		s.Name = "未命名会话"
	}
	if s.FolderID != nil && *s.FolderID == "" {
		s.FolderID = nil
	}
	if s.Port == 0 {
		s.Port = 22
	}
	s.Auth = normalizeAuth(s.Auth)
	if s.Term == "" {
		s.Term = "xterm-256color"
	}
	if s.FontSize == 0 {
		s.FontSize = 14
	}
	if s.FontFamily == "" {
		s.FontFamily = "Consolas"
	}
	if s.ColorScheme == "" {
		s.ColorScheme = "traditional"
	}
	if s.Scrollback == 0 {
		s.Scrollback = 5000
	}
	return s
}

// normalizeFolder 补全文件夹字段。
func normalizeFolder(f Folder) Folder {
	if f.Name == "" {
		f.Name = "未命名文件夹"
	}
	if f.ParentID != nil && *f.ParentID == "" {
		f.ParentID = nil
	}
	return f
}

// Normalize 规范化整份数据：丢掉没有 id 的脏数据、补齐默认值、
// 保证 folders/sessions 是空数组而不是 null、version 恒为 1。
func Normalize(d Data) Data {
	out := Data{Version: 1, Folders: []Folder{}, Sessions: []Session{}}
	for _, f := range d.Folders {
		if strings.TrimSpace(f.ID) == "" {
			continue
		}
		out.Folders = append(out.Folders, normalizeFolder(f))
	}
	for _, s := range d.Sessions {
		if strings.TrimSpace(s.ID) == "" {
			continue
		}
		out.Sessions = append(out.Sessions, normalizeSession(s))
	}
	return out
}

// ---------------------------------------------------------------------------
// 读取（宽容）
// ---------------------------------------------------------------------------

// sessionRaw 是宽松解析用的中间结构：所有字段都可缺省、类型不对也不报错。
type sessionRaw struct {
	ID          *flexString     `json:"id"`
	Name        *flexString     `json:"name"`
	FolderID    *flexString     `json:"folderId"`
	Protocol    *flexString     `json:"protocol"`
	Host        *flexString     `json:"host"`
	Port        *Num            `json:"port"`
	Username    *flexString     `json:"username"`
	Auth        json.RawMessage `json:"auth"`
	Term        *flexString     `json:"term"`
	FontSize    *Num            `json:"fontSize"`
	FontFamily  *flexString     `json:"fontFamily"`
	ColorScheme *flexString     `json:"colorScheme"`
	TuiScheme   *flexString     `json:"tuiScheme"`
	Scrollback  *Num            `json:"scrollback"`
	Logging     json.RawMessage `json:"logging"`

	AcceptNewHostKey json.RawMessage `json:"acceptNewHostKey"`
	StartCommand     *flexString     `json:"startCommand"`
}

// parseAuth 从任意 JSON 里尽量读出认证配置。
func parseAuth(raw json.RawMessage) Auth {
	a := Auth{Method: "password"}
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || t[0] != '{' {
		return a
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(t, &m); err != nil {
		return a
	}
	a.Method = strFromRaw(m["method"], "password")
	/*
	 * 读到的是磁盘上的存储形式，需要解密才能用。
	 * DecryptSecret 对没有 dpapi: 前缀的旧明文原样返回，
	 * 所以这里不需要判断"是老文件还是新文件"。
	 */
	a.Password = DecryptSecret(strFromRaw(m["password"], ""))
	a.KeyPath = strFromRaw(m["keyPath"], "")
	a.PrivateKey = DecryptSecret(strFromRaw(m["privateKey"], ""))
	a.Passphrase = DecryptSecret(strFromRaw(m["passphrase"], ""))
	return normalizeAuth(a)
}

// parseLogging 从任意 JSON 里读出日志开关。
func parseLogging(raw json.RawMessage) Logging {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || t[0] != '{' {
		return Logging{}
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(t, &m); err != nil {
		return Logging{}
	}
	return Logging{Enabled: truthy(m["enabled"])}
}

// parseSession 解析单条会话；没有 id 的条目直接丢弃。
func parseSession(raw json.RawMessage) (Session, bool) {
	var r sessionRaw
	if err := json.Unmarshal(raw, &r); err != nil {
		return Session{}, false
	}
	if r.ID == nil || strings.TrimSpace(string(*r.ID)) == "" {
		return Session{}, false
	}
	s := Session{
		ID:       strings.TrimSpace(string(*r.ID)),
		Logging:  parseLogging(r.Logging),
		Auth:     parseAuth(r.Auth),
		Protocol: "",
	}
	if r.Name != nil {
		s.Name = string(*r.Name)
	}
	if r.FolderID != nil && *r.FolderID != "" {
		s.FolderID = strPtr(string(*r.FolderID))
	}
	if r.Protocol != nil {
		s.Protocol = string(*r.Protocol)
	}
	if r.Host != nil {
		s.Host = string(*r.Host)
	}
	if r.Port != nil {
		s.Port = *r.Port
	}
	if r.Username != nil {
		s.Username = string(*r.Username)
	}
	if r.Term != nil {
		s.Term = string(*r.Term)
	}
	if r.FontSize != nil {
		s.FontSize = *r.FontSize
	}
	if r.FontFamily != nil {
		s.FontFamily = string(*r.FontFamily)
	}
	if r.ColorScheme != nil {
		s.ColorScheme = string(*r.ColorScheme)
	}
	/*
	 * TuiScheme 不做默认值填充（不像 ColorScheme 默认 traditional）：
	 * 空值表示"跟随全局配色"，这是有意义的语义，
	 * 强行填一个 green 会让用户切回全局配色后失效。
	 */
	if r.TuiScheme != nil {
		s.TuiScheme = string(*r.TuiScheme)
	}
	if r.Scrollback != nil {
		s.Scrollback = *r.Scrollback
	}
	if r.StartCommand != nil {
		s.StartCommand = string(*r.StartCommand)
	}
	s.AcceptNewHostKey = boolFromRaw(r.AcceptNewHostKey, false)
	return s, true
}

// parseFolder 解析单个文件夹；没有 id 的条目丢弃。
// expanded 的规则和 Node 版一致：只有显式写成 false 才是收起，其它都是展开。
func parseFolder(raw json.RawMessage) (Folder, bool) {
	var f Folder
	if err := json.Unmarshal(raw, &f); err != nil {
		return Folder{}, false
	}
	if strings.TrimSpace(f.ID) == "" {
		return Folder{}, false
	}
	return f, true
}

// Parse 把 sessions.json 的原始字节解析成 Data。
// 只要顶层是 JSON 对象就不返回错误：坏掉的文件夹/会话会被逐条跳过。
func Parse(raw []byte) (Data, error) {
	// 同样剥掉 UTF-8 BOM：用记事本/PowerShell 保存过的文件会带它，
	// 直接交给 encoding/json 会报 "invalid character 'ï'"。
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return Data{}, fmt.Errorf("sessions.json 解析失败: %w", err)
	}
	data := Data{Folders: []Folder{}, Sessions: []Session{}}

	if rawFolders, ok := top["folders"]; ok {
		var items []json.RawMessage
		if err := json.Unmarshal(rawFolders, &items); err == nil {
			for _, item := range items {
				if f, ok := parseFolder(item); ok {
					data.Folders = append(data.Folders, f)
				}
			}
		}
	}
	if rawSessions, ok := top["sessions"]; ok {
		var items []json.RawMessage
		if err := json.Unmarshal(rawSessions, &items); err == nil {
			for _, item := range items {
				if s, ok := parseSession(item); ok {
					data.Sessions = append(data.Sessions, s)
				}
			}
		}
	}
	return Normalize(data), nil
}

// ReadSessionsFile 读取并解析 sessions.json，出错时返回错误（不会写盘）。
func ReadSessionsFile() (Data, error) {
	raw, err := os.ReadFile(SessionsPath())
	if err != nil {
		return Data{}, err
	}
	return Parse(raw)
}

// LoadSessions 读取会话数据，行为与 Node 版 loadSessions() 一致：
//   - 文件不存在 / JSON 损坏：返回默认数据，并尝试把默认数据写回磁盘；
//   - 文件正常但 folders 和 sessions 都是空的：返回默认数据（不写盘）；
//   - 其它情况：返回规范化后的数据。
func LoadSessions() Data {
	data, err := ReadSessionsFile()
	if err != nil {
		fallback := DefaultData()
		_ = WriteJSONAtomic(SessionsPath(), fallback)
		return fallback
	}
	if len(data.Folders) == 0 && len(data.Sessions) == 0 {
		return DefaultData()
	}
	return data
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

// SaveSessions 规范化并原子写入 sessions.json，返回真正落盘的数据。
func SaveSessions(data Data) (Data, error) {
	normalized := Normalize(data)
	/*
	 * 落盘前把敏感字段加密。
	 *
	 * 为什么在保存这一层做，而不是在 Auth 的 MarshalJSON 里：
	 *   Auth 也会出现在 API 返回值里（前端要拿密码去连 SSH），
	 *   如果序列化就加密，前端拿到的是密文，连不上服务器。
	 *   只有在"写文件"这个出口加密，才能做到
	 *   内存里明文、磁盘上密文。
	 *
	 * sealData 返回的是副本，不会改动调用方持有的 data。
	 */
	if err := WriteJSONAtomic(SessionsPath(), sealData(normalized)); err != nil {
		return normalized, err
	}
	return normalized, nil
}

/*
 * sealData 返回一份敏感字段已加密的副本，用于落盘。
 *
 * 必须返回副本：调用方（UpdateSessions 等）持有的 data 还要
 * 继续在内存里用（比如立刻拿去连 SSH），不能被就地改掉。
 *
 * 加密范围：password / privateKey / passphrase。
 * keyPath 是文件路径，不敏感，保持明文方便用户自己检查配置。
 */
func sealData(data Data) Data {
	out := Data{
		Version:  data.Version,
		Folders:  data.Folders,
		Sessions: make([]Session, len(data.Sessions)),
	}
	copy(out.Sessions, data.Sessions)

	for i := range out.Sessions {
		a := out.Sessions[i].Auth
		a.Password = EncryptSecret(a.Password)
		a.PrivateKey = EncryptSecret(a.PrivateKey)
		a.Passphrase = EncryptSecret(a.Passphrase)
		out.Sessions[i].Auth = a
	}
	return out
}

// sessionsMu 串行化「读—改—写」，避免两个窗口同时保存互相覆盖。
var sessionsMu sync.Mutex

// UpdateSessions 在一个加锁的事务里完成「读取 → 修改 → 写回」，
// fn 里对 *Data 做的修改会被原子保存。fn 返回错误时不写盘。
func UpdateSessions(fn func(*Data) error) (Data, error) {
	sessionsMu.Lock()
	defer sessionsMu.Unlock()

	data := LoadSessions()
	if fn != nil {
		if err := fn(&data); err != nil {
			return data, err
		}
	}
	return SaveSessions(data)
}

// ---------------------------------------------------------------------------
// 原子写入
// ---------------------------------------------------------------------------

// WriteJSONAtomic 把 value 以 JSON.stringify(value, null, 2) 的格式原子写入 path。
// 先写同目录临时文件再 rename，rename 在同一分区内是原子操作，
// 因此 sessions.json 要么是旧内容、要么是新内容，不会出现半截文件。
func WriteJSONAtomic(path string, value any) error {
	if err := EnsureDataDirs(); err != nil {
		return fmt.Errorf("创建数据目录失败: %w", err)
	}

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false) // 与 JSON.stringify 一致：< > & 原样输出
	enc.SetIndent("", "  ")  // 两空格缩进
	if err := enc.Encode(value); err != nil {
		return fmt.Errorf("序列化 %s 失败: %w", path, err)
	}
	// json.Encoder 会在末尾加换行，Node 版没有，去掉以保证逐字节一致
	payload := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))

	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, payload, 0o644); err != nil {
		return fmt.Errorf("写入临时文件失败: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("替换 %s 失败: %w", path, err)
	}
	return nil
}

// ---------------------------------------------------------------------------
// ID 生成
// ---------------------------------------------------------------------------

const idAlphabet = "0123456789abcdefghijklmnopqrstuvwxyz"

// UID 生成和 Node 版 uid() 同形状的 id：<前缀>_<毫秒时间戳 base36><6 位随机>。
// 例：sess_mxpdhj30tffzk
func UID(prefix string) string {
	if prefix == "" {
		prefix = "id"
	}
	return fmt.Sprintf("%s_%s%s", prefix, strconv.FormatInt(time.Now().UnixMilli(), 36), randomSuffix(6))
}

// NewSessionID 生成 sess_ 开头的会话 id。
func NewSessionID() string { return UID("sess") }

// NewFolderID 生成 folder_ 开头的文件夹 id。
func NewFolderID() string { return UID("folder") }

// randomSuffix 生成 n 位 0-9a-z 随机串（crypto/rand，失败时退化为时间戳）。
func randomSuffix(n int) string {
	const bufSize = 32
	out := make([]byte, 0, n)
	block := make([]byte, bufSize)
	for len(out) < n {
		if _, err := rand.Read(block); err != nil {
			stamp := strconv.FormatInt(time.Now().UnixNano(), 36)
			for len(out) < n {
				out = append(out, stamp[len(out)%len(stamp)])
			}
			break
		}
		for _, b := range block {
			out = append(out, idAlphabet[int(b)%len(idAlphabet)])
			if len(out) >= n {
				break
			}
		}
	}
	return string(out)
}

// ---------------------------------------------------------------------------
// 内存中的 CRUD（对应 Electron 版 UI 里的会话/文件夹操作）
// ---------------------------------------------------------------------------

// strPtr 返回字符串指针（用于 folderId/parentId 这类可空字段）。
func strPtr(s string) *string { return &s }

// cloneSession 深拷贝一条会话，避免两条记录共享同一个 folderId 指针。
func cloneSession(s Session) Session {
	if s.FolderID != nil {
		s.FolderID = strPtr(*s.FolderID)
	}
	return s
}

// FindSession 按 id 查找会话，找不到返回 nil。
func (d *Data) FindSession(id string) *Session {
	for i := range d.Sessions {
		if d.Sessions[i].ID == id {
			return &d.Sessions[i]
		}
	}
	return nil
}

// SessionIndex 返回会话在数组里的下标，找不到返回 -1。
func (d *Data) SessionIndex(id string) int {
	for i := range d.Sessions {
		if d.Sessions[i].ID == id {
			return i
		}
	}
	return -1
}

// UpsertSession 新增或更新一条会话：
//   - ID 为空时自动生成新 id 并追加；
//   - ID 已存在时原地替换（保持列表顺序）；
//   - ID 不存在时追加到末尾。
//
// 返回规范化后的会话副本。
func (d *Data) UpsertSession(s Session) Session {
	s = normalizeSession(cloneSession(s))
	if s.ID == "" {
		s.ID = NewSessionID()
	}
	if i := d.SessionIndex(s.ID); i >= 0 {
		d.Sessions[i] = s
	} else {
		d.Sessions = append(d.Sessions, s)
	}
	return s
}

// DeleteSession 删除会话，返回是否真的删掉了。
func (d *Data) DeleteSession(id string) bool {
	i := d.SessionIndex(id)
	if i < 0 {
		return false
	}
	d.Sessions = append(d.Sessions[:i], d.Sessions[i+1:]...)
	return true
}

// DuplicateSession 复制一条会话（新 id，名字加「(副本)」），返回副本。
func (d *Data) DuplicateSession(id string) (Session, bool) {
	src := d.FindSession(id)
	if src == nil {
		return Session{}, false
	}
	copySession := cloneSession(*src)
	copySession.ID = NewSessionID()
	copySession.Name = src.Name + " (副本)"
	copySession = normalizeSession(copySession)
	d.Sessions = append(d.Sessions, copySession)
	return copySession, true
}

// MoveSession 把会话移动到指定文件夹，folderID 传空字符串表示移到根。
func (d *Data) MoveSession(id, folderID string) bool {
	s := d.FindSession(id)
	if s == nil {
		return false
	}
	if folderID == "" {
		s.FolderID = nil
	} else {
		s.FolderID = strPtr(folderID)
	}
	return true
}

// ReorderSessions 按 ids 给出的顺序重排会话；未列出的会话保持原顺序追加在后面。
func (d *Data) ReorderSessions(ids []string) {
	if len(ids) == 0 || len(d.Sessions) == 0 {
		return
	}
	byID := make(map[string]Session, len(d.Sessions))
	for _, s := range d.Sessions {
		byID[s.ID] = s
	}
	out := make([]Session, 0, len(d.Sessions))
	used := make(map[string]bool, len(ids))
	for _, id := range ids {
		if s, ok := byID[id]; ok && !used[id] {
			out = append(out, s)
			used[id] = true
		}
	}
	for _, s := range d.Sessions {
		if !used[s.ID] {
			out = append(out, s)
		}
	}
	d.Sessions = out
}

// FindFolder 按 id 查找文件夹，找不到返回 nil。
func (d *Data) FindFolder(id string) *Folder {
	for i := range d.Folders {
		if d.Folders[i].ID == id {
			return &d.Folders[i]
		}
	}
	return nil
}

// UpsertFolder 新增或更新文件夹。ID 为空时自动生成；父文件夹不存在时挂到根上。
func (d *Data) UpsertFolder(f Folder) Folder {
	// 新文件夹默认展开（和 Node 版 createFolder 的 expanded: true 一致）；
	// 更新已有文件夹时保留调用方给的值。
	if strings.TrimSpace(f.ID) == "" {
		f.Expanded = true
	}
	f = normalizeFolder(f)
	if f.ID == "" {
		f.ID = NewFolderID()
	}
	if f.ParentID != nil && d.FindFolder(*f.ParentID) == nil {
		f.ParentID = nil // 避免出现悬空的父节点
	}
	if f.ParentID != nil && *f.ParentID == f.ID {
		f.ParentID = nil
	}
	for i := range d.Folders {
		if d.Folders[i].ID == f.ID {
			d.Folders[i] = f
			return f
		}
	}
	d.Folders = append(d.Folders, f)
	return f
}

// RenameFolder 重命名文件夹。
func (d *Data) RenameFolder(id, name string) bool {
	f := d.FindFolder(id)
	if f == nil {
		return false
	}
	f.Name = name
	*f = normalizeFolder(*f)
	return true
}

// SetFolderExpanded 记住文件夹的展开/收起状态。
func (d *Data) SetFolderExpanded(id string, expanded bool) bool {
	f := d.FindFolder(id)
	if f == nil {
		return false
	}
	f.Expanded = expanded
	return true
}

// DeleteFolder 递归删除文件夹及其所有子文件夹，
// 并把原本在这些文件夹里的会话的 folderId 置为 null（和 Node 版行为一致）。
// 返回是否删掉了至少一个文件夹。
func (d *Data) DeleteFolder(id string) bool {
	if d.FindFolder(id) == nil {
		return false
	}
	remove := map[string]bool{id: true}
	// 逐层扩散，直到没有新的子文件夹
	for changed := true; changed; {
		changed = false
		for _, f := range d.Folders {
			if f.ParentID != nil && remove[*f.ParentID] && !remove[f.ID] {
				remove[f.ID] = true
				changed = true
			}
		}
	}
	kept := d.Folders[:0]
	for _, f := range d.Folders {
		if !remove[f.ID] {
			kept = append(kept, f)
		}
	}
	d.Folders = kept
	for i := range d.Sessions {
		if d.Sessions[i].FolderID != nil && remove[*d.Sessions[i].FolderID] {
			d.Sessions[i].FolderID = nil
		}
	}
	return true
}

// FolderSessions 返回某个文件夹下的会话（folderID 传空字符串表示根目录）。
func (d *Data) FolderSessions(folderID string) []Session {
	out := []Session{}
	for _, s := range d.Sessions {
		inRoot := s.FolderID == nil
		if folderID == "" {
			if inRoot {
				out = append(out, s)
			}
			continue
		}
		if s.FolderID != nil && *s.FolderID == folderID {
			out = append(out, s)
		}
	}
	return out
}

// ChildFolders 返回某个文件夹的直接子文件夹（parentID 传空字符串表示根目录）。
func (d *Data) ChildFolders(parentID string) []Folder {
	out := []Folder{}
	for _, f := range d.Folders {
		inRoot := f.ParentID == nil
		if parentID == "" {
			if inRoot {
				out = append(out, f)
			}
			continue
		}
		if f.ParentID != nil && *f.ParentID == parentID {
			out = append(out, f)
		}
	}
	return out
}

// FolderPath 返回文件夹从根到自身的名称路径，用于界面面包屑。
func (d *Data) FolderPath(id string) []string {
	path := []string{}
	seen := map[string]bool{}
	for id != "" && !seen[id] {
		seen[id] = true
		f := d.FindFolder(id)
		if f == nil {
			break
		}
		path = append([]string{f.Name}, path...)
		if f.ParentID == nil {
			break
		}
		id = *f.ParentID
	}
	return path
}
