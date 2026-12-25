package store

import (
	"encoding/json"
	"testing"
)

/*
 * 首页 Alt+T 改的是 settings.tuiScheme。
 *
 * 以前它不在 settingsKnownKeys 里，靠 Extras 兜底存 —— 能用但不对，
 * Extras 的用途是"保住未知字段"，不该拿来当正式字段的存储位置。
 * 这个测试钉死：tuiScheme 能经 ApplySettingsPatch 落盘、再被 LoadSettings 读回。
 */
func TestSettingsTuiSchemeRoundTrip(t *testing.T) {
	dir := t.TempDir()
	SetDataDir(dir)
	defer SetDataDir("")

	got, err := ApplySettingsPatch(json.RawMessage(`{"theme":"tui","tuiScheme":"amber"}`))
	if err != nil {
		t.Fatalf("写入失败: %v", err)
	}
	if got.TuiScheme != "amber" {
		t.Fatalf("返回值 tuiScheme = %q, 期望 amber", got.TuiScheme)
	}

	// 重新从磁盘读，确认真的落盘了而不只是内存里改了
	back := LoadSettings()
	if back.TuiScheme != "amber" {
		t.Fatalf("读回 tuiScheme = %q, 期望 amber", back.TuiScheme)
	}
	if back.Theme != "tui" {
		t.Fatalf("读回 theme = %q, 期望 tui", back.Theme)
	}

	// 再改一次，确认后写的覆盖前写的
	if _, err := ApplySettingsPatch(json.RawMessage(`{"tuiScheme":"macos"}`)); err != nil {
		t.Fatalf("二次写入失败: %v", err)
	}
	if back := LoadSettings(); back.TuiScheme != "macos" {
		t.Fatalf("二次读回 = %q, 期望 macos", back.TuiScheme)
	}

	// theme 不该被第二次 patch 抹掉（增量合并）
	if back := LoadSettings(); back.Theme != "tui" {
		t.Fatalf("增量合并后 theme = %q, 期望仍是 tui", back.Theme)
	}
}
