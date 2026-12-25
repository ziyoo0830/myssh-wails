package store

// settings.go —— 应用设置的持久化
//
// # 与 Electron 版的关系
//
// Electron 版把设置存在 localStorage 的 "myssh.settings" 键里（ui/src/store.js），
// 并不落文件。Go 这边必须落文件（Wails 的 WebView2 存储目录不稳定，重装就会丢），
// 所以把同一份对象写到 %APPDATA%\MySSH\data\settings.json。
//
// 为了两个版本能互相“搬家”，这里**沿用 localStorage 里的字段名和取值范围**：
//
//	{
//	  "fontSize": 14,
//	  "scheme": "traditional",
//	  "showTree": true,
//	  "treeAutoHide": false,
//	  "showToolbar": true,
//	  "showStatus": false,
//	  "dock": "left",
//	  "notify": false,
//	  "panelWidth": 260,
//	  "menuCollapsed": false,
//	  "theme": "system",
//	  "tuiPrompt": false,
//	  "schema": 6
//	}
//
// 也就是说：把 settings.json 的内容原样塞进 localStorage.setItem('myssh.settings', ...)
// 就是 Electron 版能直接读的设置；反过来把 localStorage 的值写到这个文件也能被 Go 读。
// 写入时还会额外保留 Go 不认识的字段（Extras），避免未来新版本加的键被老代码抹掉。
//
// Wails 版新增、Electron 版不认识的字段一律 omitempty：
//   - fontFamily：终端字体，Electron 版固定在会话级别，这里给全局默认值；
//   - paneLayout：上次退出时的窗格分栏树，结构同 UI 里的 tab.layout。
//
// 读取同样宽容：文件不存在、JSON 坏了、字段类型不对，都退回默认值。

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
)

// ---------------------------------------------------------------------------
// 窗格布局
// ---------------------------------------------------------------------------

// PaneNode 是窗格分栏树的节点，和前端 store.js 的 makeLeaf / makeSplit 完全对应：
//
//	叶子：{ "type": "leaf", "paneId": "pane_xxx" }
//	分栏：{ "type": "split", "id": "split_xxx", "direction": "row",
//	        "children": [...], "sizes": [50, 50] }
//
// 这样前端可以原样 JSON.parse 回来继续用，不需要转换。
type PaneNode struct {
	Type      string     `json:"type"`                // leaf | split
	PaneID    string     `json:"paneId,omitempty"`    // 仅 leaf
	ID        string     `json:"id,omitempty"`        // 仅 split
	Direction string     `json:"direction,omitempty"` // 仅 split：row（左右）| column（上下）
	Children  []PaneNode `json:"children,omitempty"`  // 仅 split
	Sizes     []float64  `json:"sizes,omitempty"`     // 仅 split：各子节点百分比
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// 主题与配色白名单（与 ui/src/lib/themes.js、store.js 保持一致）。
var (
	validThemes  = map[string]bool{"light": true, "dark": true, "system": true, "crt": true, "tui": true}
	validSchemes = map[string]bool{
		"traditional": true, "classic": true, "solarized": true,
		"monokai": true, "ubuntu": true, "white": true, "tui": true,
	}
	// 字号范围与 Electron 版菜单一致：8–40。
	minFontSize = 8
	maxFontSize = 40
	// 侧栏宽度范围与 Electron 版一致：150–460。
	minPanelWidth = 150
	maxPanelWidth = 460
)

// Settings 是应用设置。字段顺序即 JSON 输出顺序。
type Settings struct {
	// FontSize 终端默认字号（8–40）。
	FontSize Num `json:"fontSize"`
	// Scheme 终端配色方案 id（见 validSchemes）。
	Scheme string `json:"scheme"`
	// ShowTree 是否显示左侧会话树。
	ShowTree bool `json:"showTree"`
	// TreeAutoHide 侧栏是否鼠标移开自动收起。
	TreeAutoHide bool `json:"treeAutoHide"`
	// ShowToolbar 是否显示顶部工具栏。
	ShowToolbar bool `json:"showToolbar"`
	// ShowStatus 是否显示底部状态栏。
	ShowStatus bool `json:"showStatus"`
	// Dock 侧栏停靠位置：left | right。
	Dock string `json:"dock"`
	// Notify 任务完成/需要介入时是否弹系统通知。
	Notify bool `json:"notify"`
	// PanelWidth 侧栏宽度（150–460）。
	PanelWidth Num `json:"panelWidth"`
	// MenuCollapsed 旧的菜单栏收起状态，保留只为兼容，始终为 false。
	MenuCollapsed bool `json:"menuCollapsed"`
	// Theme 外观：light | dark | system | crt | tui。
	Theme string `json:"theme"`
	// TuiScheme TUI 皮肤下的配色方案：green | amber | cyan | gray | macos。
	//
	// 首页按 Alt+T 改的就是它。以前它不在已知字段里，靠 Extras 兜底保存 ——
	// 能用，但 Extras 的用途是"保住未知字段"，不该拿来当正式字段的存储。
	TuiScheme string `json:"tuiScheme,omitempty"`
	// TUIPrompt 连接时是否注入 PS1（不改服务器文件）。
	TUIPrompt bool `json:"tuiPrompt"`
	// PerformanceMode 关掉所有界面动画和毛玻璃，让终端即时响应。
	// 默认 true —— 终端工具首要需求是跟手。
	PerformanceMode bool `json:"performanceMode"`
	// Schema 设置结构版本，Electron 版当前是 6。
	Schema Num `json:"schema"`

	// FontFamily 终端字体（Wails 新增，Electron 版不读）。
	FontFamily string `json:"fontFamily,omitempty"`
	// Scrollback 默认回滚行数（Wails 新增）。
	Scrollback Num `json:"scrollback,omitempty"`
	// PaneLayout 上次退出时的窗格分栏树（Wails 新增）。
	PaneLayout *PaneNode `json:"paneLayout,omitempty"`
	// LastSessionID 上次打开的会话，启动时自动连接（Wails 新增）。
	LastSessionID string `json:"lastSessionId,omitempty"`

	// Extras 保存 Go 不认识的字段，写回时原样带上，避免丢失新版本写的键。
	Extras map[string]json.RawMessage `json:"-"`
}

// 已知字段名，用于区分 Extras。
var settingsKnownKeys = map[string]bool{
	"fontSize": true, "scheme": true, "showTree": true, "treeAutoHide": true,
	"showToolbar": true, "showStatus": true, "dock": true, "notify": true,
	"panelWidth": true, "menuCollapsed": true, "theme": true, "tuiPrompt": true,
	"performanceMode": true, "tuiScheme": true,
	"schema": true, "fontFamily": true, "scrollback": true, "paneLayout": true,
	"lastSessionId": true,
}

// DefaultSettings 返回首次启动的默认设置，取值与 Electron 版 loadSettings() 的 defaults 一致。
func DefaultSettings() Settings {
	return Settings{
		FontSize:        14,
		Scheme:          "traditional",
		ShowTree:        true,
		TreeAutoHide:    false,
		ShowToolbar:     true,
		ShowStatus:      false,
		Dock:            "left",
		Notify:          false,
		PanelWidth:      260,
		MenuCollapsed:   false,
		Theme:           "system",
		TUIPrompt:       false,
		PerformanceMode: true,
		Schema:          6,
		FontFamily:      "Consolas",
		Scrollback:      5000,
		Extras:          map[string]json.RawMessage{},
	}
}

// clamp 把 v 限制在 [lo, hi]。
func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// Normalize 按 Electron 版的规则校正设置：
//   - theme 不在白名单里 → system；
//   - dock 只允许 left/right，旧的 top/bottom 归一到 left；
//   - scheme 不认识 → traditional；
//   - fontSize / panelWidth 夹到合法区间；
//   - schema 缺失时补 6，并清掉已废弃的 menuCollapsed。
func (s Settings) Normalize() Settings {
	out := s
	if !validThemes[out.Theme] {
		out.Theme = "system"
	}
	if out.Dock != "right" {
		out.Dock = "left"
	}
	if !validSchemes[out.Scheme] {
		out.Scheme = "traditional"
	}
	if out.FontSize == 0 {
		out.FontSize = 14
	}
	out.FontSize = Num(clamp(out.FontSize.Int(), minFontSize, maxFontSize))
	if out.PanelWidth == 0 {
		out.PanelWidth = 260
	}
	out.PanelWidth = Num(clamp(out.PanelWidth.Int(), minPanelWidth, maxPanelWidth))
	if out.FontFamily == "" {
		out.FontFamily = "Consolas"
	}
	if out.Scrollback == 0 {
		out.Scrollback = 5000
	}
	if out.Schema == 0 {
		out.Schema = 6
	}
	// 顶部菜单栏已经不存在，这个状态一律清掉（和 Electron 的 schema 6 迁移一致）
	out.MenuCollapsed = false
	if out.Extras == nil {
		out.Extras = map[string]json.RawMessage{}
	}
	return out
}

// ParseSettings 把 settings.json（或 localStorage 里的字符串）解析成 Settings。
// 传入空内容时返回默认设置；语法错误会返回错误，由调用方决定是否兜底。
func ParseSettings(raw []byte) (Settings, error) {
	s := DefaultSettings()
	/*
	 * 先剥掉 UTF-8 BOM。
	 *
	 * 用记事本或 PowerShell 的 Set-Content 保存过 JSON 的话，
	 * 文件开头会带 EF BB BF，encoding/json 会直接报
	 * "invalid character 'ï'"。用户看不出任何异常，只觉得
	 * "设置改了但界面没变" —— 实际上整个文件被当成损坏而回退默认值。
	 */
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return s, nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &m); err != nil {
		return DefaultSettings(), fmt.Errorf("settings.json 解析失败: %w", err)
	}
	if v, ok := m["fontSize"]; ok {
		var n Num
		if err := n.UnmarshalJSON(v); err == nil && n != 0 {
			s.FontSize = n
		}
	}
	if v, ok := m["scheme"]; ok {
		s.Scheme = strFromRaw(v, s.Scheme)
	}
	if v, ok := m["showTree"]; ok {
		s.ShowTree = truthy(v)
	}
	if v, ok := m["treeAutoHide"]; ok {
		s.TreeAutoHide = truthy(v)
	}
	if v, ok := m["showToolbar"]; ok {
		s.ShowToolbar = truthy(v)
	}
	if v, ok := m["showStatus"]; ok {
		s.ShowStatus = truthy(v)
	}
	if v, ok := m["dock"]; ok {
		s.Dock = strFromRaw(v, s.Dock)
	}
	if v, ok := m["notify"]; ok {
		s.Notify = truthy(v)
	}
	if v, ok := m["panelWidth"]; ok {
		var n Num
		if err := n.UnmarshalJSON(v); err == nil && n != 0 {
			s.PanelWidth = n
		}
	}
	if v, ok := m["menuCollapsed"]; ok {
		s.MenuCollapsed = truthy(v)
	}
	if v, ok := m["theme"]; ok {
		s.Theme = strFromRaw(v, s.Theme)
	}
	if v, ok := m["tuiScheme"]; ok {
		s.TuiScheme = strFromRaw(v, s.TuiScheme)
	}
	if v, ok := m["tuiPrompt"]; ok {
		s.TUIPrompt = truthy(v)
	}
	if v, ok := m["performanceMode"]; ok {
		s.PerformanceMode = truthy(v)
	}
	if v, ok := m["schema"]; ok {
		var n Num
		if err := n.UnmarshalJSON(v); err == nil && n != 0 {
			s.Schema = n
		}
	}
	if v, ok := m["fontFamily"]; ok {
		s.FontFamily = strFromRaw(v, s.FontFamily)
	}
	if v, ok := m["scrollback"]; ok {
		var n Num
		if err := n.UnmarshalJSON(v); err == nil && n != 0 {
			s.Scrollback = n
		}
	}
	if v, ok := m["paneLayout"]; ok && len(bytes.TrimSpace(v)) > 0 && !bytes.Equal(bytes.TrimSpace(v), []byte("null")) {
		var node PaneNode
		if err := json.Unmarshal(v, &node); err == nil && (node.Type != "" || len(node.Children) > 0) {
			s.PaneLayout = &node
		}
	}
	if v, ok := m["lastSessionId"]; ok {
		s.LastSessionID = strFromRaw(v, "")
	}

	// 保留未知字段
	for key, value := range m {
		if settingsKnownKeys[key] {
			continue
		}
		if s.Extras == nil {
			s.Extras = map[string]json.RawMessage{}
		}
		s.Extras[key] = value
	}
	return s.Normalize(), nil
}

// MarshalJSON 先按声明顺序输出已知字段，再把未知字段按名字排序追加，
// 这样文件内容稳定、diff 好看，同时不丢字段。
func (s Settings) MarshalJSON() ([]byte, error) {
	type pair struct {
		key   string
		value any
	}
	ordered := []pair{
		{"fontSize", s.FontSize},
		{"scheme", s.Scheme},
		{"showTree", s.ShowTree},
		{"treeAutoHide", s.TreeAutoHide},
		{"showToolbar", s.ShowToolbar},
		{"showStatus", s.ShowStatus},
		{"dock", s.Dock},
		{"notify", s.Notify},
		{"panelWidth", s.PanelWidth},
		{"menuCollapsed", s.MenuCollapsed},
		{"theme", s.Theme},
		{"tuiPrompt", s.TUIPrompt},
		{"performanceMode", s.PerformanceMode},
		{"schema", s.Schema},
	}
	/*
	 * tuiScheme 有值才写。
	 *
	 * 放在 theme 旁边是为了顺序合理（都是外观相关），
	 * 用 omitempty 语义是因为 Electron 版 settings 里没有这个键，
	 * 写空串会让两边的文件多出一个无意义的字段。
	 */
	if s.TuiScheme != "" {
		ordered = append(ordered, pair{"tuiScheme", s.TuiScheme})
	}
	// omitempty 的扩展字段，有值才写
	if s.FontFamily != "" {
		ordered = append(ordered, pair{"fontFamily", s.FontFamily})
	}
	if s.Scrollback != 0 {
		ordered = append(ordered, pair{"scrollback", s.Scrollback})
	}
	if s.PaneLayout != nil {
		ordered = append(ordered, pair{"paneLayout", s.PaneLayout})
	}
	if s.LastSessionID != "" {
		ordered = append(ordered, pair{"lastSessionId", s.LastSessionID})
	}

	var buf bytes.Buffer
	buf.WriteByte('{')
	first := true
	writePair := func(key string, value any) error {
		raw, err := marshalNoEscape(value)
		if err != nil {
			return err
		}
		if !first {
			buf.WriteByte(',')
		}
		first = false
		keyJSON, _ := marshalNoEscape(key)
		buf.Write(keyJSON)
		buf.WriteByte(':')
		buf.Write(raw)
		return nil
	}
	for _, item := range ordered {
		if err := writePair(item.key, item.value); err != nil {
			return nil, err
		}
	}
	if len(s.Extras) > 0 {
		keys := make([]string, 0, len(s.Extras))
		for key := range s.Extras {
			if settingsKnownKeys[key] {
				continue
			}
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			raw := s.Extras[key]
			if len(bytes.TrimSpace(raw)) == 0 {
				continue
			}
			if !first {
				buf.WriteByte(',')
			}
			first = false
			keyJSON, _ := marshalNoEscape(key)
			buf.Write(keyJSON)
			buf.WriteByte(':')
			buf.Write(raw)
		}
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// marshalNoEscape 序列化单个值，且不转义 < > &（与 JSON.stringify 一致）。
func marshalNoEscape(value any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// ---------------------------------------------------------------------------
// 文件读写
// ---------------------------------------------------------------------------

// ReadSettingsFile 读取 settings.json；文件不存在时返回 (默认设置, os.ErrNotExist)。
func ReadSettingsFile() (Settings, error) {
	raw, err := os.ReadFile(SettingsPath())
	if err != nil {
		return DefaultSettings(), err
	}
	s, err := ParseSettings(raw)
	if err != nil {
		return DefaultSettings(), err
	}
	return s, nil
}

// LoadSettings 读取设置，任何错误（不存在 / 损坏）都退回默认值，不会让程序起不来。
func LoadSettings() Settings {
	s, err := ReadSettingsFile()
	if err != nil {
		return DefaultSettings().Normalize()
	}
	return s
}

// SaveSettings 规范化并原子写入 settings.json。
func SaveSettings(s Settings) (Settings, error) {
	normalized := s.Normalize()
	if err := WriteJSONAtomic(SettingsPath(), normalized); err != nil {
		return normalized, err
	}
	return normalized, nil
}

// ApplySettingsPatch 把前端传来的部分字段合并进现有设置并保存。
// patch 是 JSON 对象；值为 null 表示删除该键（已知字段则恢复默认值）。
func ApplySettingsPatch(patch json.RawMessage) (Settings, error) {
	current := LoadSettings()
	trimmed := bytes.TrimSpace(patch)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return current, nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &m); err != nil {
		return current, fmt.Errorf("设置格式不正确: %w", err)
	}
	// 把现有设置和补丁合并成一个完整对象再解析，复用 ParseSettings 的容错逻辑
	merged := map[string]json.RawMessage{}
	if raw, err := json.Marshal(current); err == nil {
		_ = json.Unmarshal(raw, &merged)
	}
	for key, value := range m {
		if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			delete(merged, key)
			continue
		}
		merged[key] = value
	}
	raw, err := json.Marshal(merged)
	if err != nil {
		return current, err
	}
	next, err := ParseSettings(raw)
	if err != nil {
		return current, err
	}
	return SaveSettings(next)
}

// settingsMu 串行化「读—改—写」。
var settingsMu sync.Mutex

// UpdateSettings 在加锁的事务里读取 → 修改 → 保存设置。
func UpdateSettings(fn func(*Settings) error) (Settings, error) {
	settingsMu.Lock()
	defer settingsMu.Unlock()

	s := LoadSettings()
	if fn != nil {
		if err := fn(&s); err != nil {
			return s, err
		}
	}
	return SaveSettings(s)
}

// ---------------------------------------------------------------------------
// 与 Electron 版 localStorage 互通
// ---------------------------------------------------------------------------

// SettingsToLocalStorageValue 把设置转成可以直接
// localStorage.setItem('myssh.settings', <返回值>) 的字符串。
func SettingsToLocalStorageValue(s Settings) (string, error) {
	raw, err := marshalNoEscape(s.Normalize())
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// SettingsFromLocalStorageValue 解析 Electron 版 localStorage 里的设置字符串，
// 用于「从旧版导入设置」。
func SettingsFromLocalStorageValue(value string) (Settings, error) {
	return ParseSettings([]byte(strings.TrimSpace(value)))
}
