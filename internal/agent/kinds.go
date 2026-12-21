package agent

import "strings"

/*
 * agent 类型识别和显示名。
 *
 * OSC 7501 上报里只有 app=hermes 这样的程序名，tmux 窗格里也只有
 * 前台命令名（claude / codex …），都要映射成「kind」（内部标识）
 * 和「label」（给用户看的名字）。
 */

// kindLabels 把程序名 / 命令名映射到显示名。
//
// 和 Electron 版 ui/src/lib/agent-detect.js 的 AGENT_LABELS 保持同一套名字。
var kindLabels = map[string]string{
	"hermes":       "Hermes",
	"claude":       "Claude Code",
	"codex":        "Codex",
	"copilot":      "GitHub Copilot CLI",
	"cursor":       "Cursor",
	"cursor-agent": "Cursor Agent CLI",
	"opencode":     "OpenCode",
	"gemini":       "Gemini CLI",
	"aider":        "Aider",
	"goose":        "Goose",
	"qwen":         "Qwen Code",
	"crush":        "Crush",
	"amp":          "Amp",
	"kimi":         "Kimi Code CLI",
	"droid":        "Droid",
	"cline":        "Cline",
	"devin":        "Devin CLI",
	"qoder":        "Qoder CLI",
	"letta":        "Letta Code",
	"grok":         "Grok CLI",
	"pi":           "Pi",
	"kiro":         "Kiro CLI",
	"maki":         "Maki",
	"dsh":          "DeepSeek Harness",
	"generic":      "Agent",
}

// KindFromApp 把 OSC 上报里的 app 值转成内部 kind。
//
// 注意：app 是 "hermes" 这类程序名，不是 agent 类型。
// 以前把它当 kind 用，结果标签显示成 "hermes"。认不出来的一律当 hermes ——
// 目前只有它在用这个协议。
func KindFromApp(app string) string {
	app = strings.ToLower(strings.TrimSpace(app))
	if app == "" {
		return "hermes"
	}
	if _, ok := kindLabels[app]; ok {
		return app
	}
	return "hermes"
}

// LabelFor 返回 kind 对应的显示名。
func LabelFor(kind string) string {
	if label, ok := kindLabels[kind]; ok {
		return label
	}
	return kind
}
