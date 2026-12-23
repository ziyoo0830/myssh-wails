package store

/*
 * 命令片段（Quick Commands / Snippets）。
 *
 * 用户把常用命令存成片段，双击就发到当前会话。
 * SecureCRT 的 Command Manager、Xshell 的 Quick Commands、
 * Termius 的 Snippets 都是这个功能。
 *
 * 为什么值得单独存一个文件而不是塞进 sessions.json：
 *   片段是"跨会话复用"的，和具体主机无关；
 *   而且数量可能上百条，混在会话文件里会让那个文件越来越大、
 *   每次保存会话都要重写全部片段。
 */

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Snippet 是一条可复用的命令。
type Snippet struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Command string `json:"command"`
	// Folder 用于分组，空表示未分类。
	Folder string `json:"folder,omitempty"`
	// SendEnter 决定发送后是否自动回车执行。
	// 有些命令（比如 sudo 密码）用户希望先看一眼再按回车。
	SendEnter bool `json:"sendEnter"`
	// CreatedAt / UpdatedAt 用毫秒时间戳，和 sessions 的时间字段保持一致。
	CreatedAt int64 `json:"createdAt"`
	UpdatedAt int64 `json:"updatedAt"`
}

// SnippetsData 是 snippets.json 的完整内容。
type SnippetsData struct {
	Version  Num       `json:"version"`
	Snippets []Snippet `json:"snippets"`
}

// 默认版本号。以后改结构时递增，方便做迁移。
const snippetsVersion = 1

var snippetsMu sync.Mutex

// SnippetsPath 返回 snippets.json 的路径。
func SnippetsPath() string {
	return filepath.Join(DataDir(), "snippets.json")
}

// LoadSnippets 读取片段列表。文件不存在或损坏时返回空列表。
//
// 为什么不返回 error：片段是辅助功能，
// 读失败不该让整个设置界面报错，给个空列表让用户能继续操作。
func LoadSnippets() SnippetsData {
	snippetsMu.Lock()
	defer snippetsMu.Unlock()
	return loadSnippetsLocked()
}

func loadSnippetsLocked() SnippetsData {
	out := SnippetsData{Version: snippetsVersion, Snippets: []Snippet{}}

	raw, err := os.ReadFile(SnippetsPath())
	if err != nil {
		return out
	}
	// 剥掉 UTF-8 BOM，和 settings/sessions 保持一致
	raw = bytesTrimBOM(raw)
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return out
	}

	var data SnippetsData
	if err := json.Unmarshal([]byte(trimmed), &data); err != nil {
		return out
	}
	if data.Snippets == nil {
		data.Snippets = []Snippet{}
	}
	if data.Version == 0 {
		data.Version = snippetsVersion
	}
	return data
}

// SaveSnippet 新增或更新一条片段（按 ID 判断）。
func SaveSnippet(s Snippet) (Snippet, error) {
	snippetsMu.Lock()
	defer snippetsMu.Unlock()

	data := loadSnippetsLocked()
	now := time.Now().UnixMilli()

	s.Name = strings.TrimSpace(s.Name)
	s.Command = strings.TrimSpace(s.Command)
	s.Folder = strings.TrimSpace(s.Folder)
	if s.Name == "" {
		return Snippet{}, fmt.Errorf("片段名称不能为空")
	}
	if s.Command == "" {
		return Snippet{}, fmt.Errorf("命令内容不能为空")
	}

	if s.ID == "" {
		s.ID = NewSessionID()
		s.CreatedAt = now
		s.UpdatedAt = now
		data.Snippets = append(data.Snippets, s)
	} else {
		found := false
		for i := range data.Snippets {
			if data.Snippets[i].ID == s.ID {
				if data.Snippets[i].CreatedAt > 0 {
					s.CreatedAt = data.Snippets[i].CreatedAt
				} else {
					s.CreatedAt = now
				}
				s.UpdatedAt = now
				data.Snippets[i] = s
				found = true
				break
			}
		}
		if !found {
			s.CreatedAt = now
			s.UpdatedAt = now
			data.Snippets = append(data.Snippets, s)
		}
	}

	// 按文件夹 + 名称排序，界面里顺序稳定
	sort.SliceStable(data.Snippets, func(i, j int) bool {
		if data.Snippets[i].Folder != data.Snippets[j].Folder {
			return data.Snippets[i].Folder < data.Snippets[j].Folder
		}
		return data.Snippets[i].Name < data.Snippets[j].Name
	})

	if err := writeSnippetsLocked(data); err != nil {
		return Snippet{}, err
	}
	return s, nil
}

// DeleteSnippet 删除一条片段。
func DeleteSnippet(id string) error {
	snippetsMu.Lock()
	defer snippetsMu.Unlock()

	data := loadSnippetsLocked()
	out := data.Snippets[:0]
	for _, s := range data.Snippets {
		if s.ID != id {
			out = append(out, s)
		}
	}
	data.Snippets = out
	return writeSnippetsLocked(data)
}

func writeSnippetsLocked(data SnippetsData) error {
	if data.Version == 0 {
		data.Version = snippetsVersion
	}
	if data.Snippets == nil {
		data.Snippets = []Snippet{}
	}
	return WriteJSONAtomic(SnippetsPath(), data)
}

// bytesTrimBOM 剥掉 UTF-8 BOM。
//
// 单独包一层是为了不引入 bytes 包（这个文件只需要这一个用途）。
func bytesTrimBOM(b []byte) []byte {
	if len(b) >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF {
		return b[3:]
	}
	return b
}
