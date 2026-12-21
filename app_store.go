package main

import (
	"myssh-wails/internal/store"
)

/*
 * 存储层接线。
 *
 * internal/store 已经实现了完整的会话读写（字段名按 Electron 版的 JSON 来），
 * 这里把它接到 App 的方法上。
 */

func (a *App) initStore() error {
	return store.EnsureDataDirs()
}

func (a *App) listSessionsInternal() (interface{}, error) {
	data := store.LoadSessions()
	return map[string]interface{}{
		"sessions": data.Sessions,
		"folders":  data.Folders,
	}, nil
}

func (a *App) saveSessionInternal(p map[string]interface{}) (interface{}, error) {
	s := sessionFromMap(p)

	var out store.Session
	_, err := store.UpdateSessions(func(d *store.Data) error {
		out = d.UpsertSession(s)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (a *App) deleteSessionInternal(id string) error {
	_, err := store.UpdateSessions(func(d *store.Data) error {
		if !d.DeleteSession(id) {
			return errNotFound("会话", id)
		}
		return nil
	})
	return err
}

func (a *App) reorderSessionsInternal(payload map[string]interface{}) error {
	ids, _ := payload["ids"].([]interface{})
	list := make([]string, 0, len(ids))
	for _, v := range ids {
		if s, ok := v.(string); ok {
			list = append(list, s)
		}
	}
	_, err := store.UpdateSessions(func(d *store.Data) error {
		d.ReorderSessions(list)
		return nil
	})
	return err
}

func (a *App) saveFolderInternal(p map[string]interface{}) (interface{}, error) {
	f := folderFromMap(p)
	var out store.Folder
	_, err := store.UpdateSessions(func(d *store.Data) error {
		out = d.UpsertFolder(f)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (a *App) deleteFolderInternal(id string) error {
	_, err := store.UpdateSessions(func(d *store.Data) error {
		if !d.DeleteFolder(id) {
			return errNotFound("文件夹", id)
		}
		return nil
	})
	return err
}

/* ---------------- 类型转换辅助 ---------------- */

func errNotFound(kind, id string) error {
	return &notFoundError{kind: kind, id: id}
}

type notFoundError struct {
	kind string
	id   string
}

func (e *notFoundError) Error() string {
	return e.kind + "不存在: " + e.id
}

func sessionFromMap(p map[string]interface{}) store.Session {
	s := store.Session{}
	s.ID = str(p, "id")
	s.Name = str(p, "name")
	s.Protocol = str(p, "protocol")
	s.Host = str(p, "host")
	s.Port = store.Num(num(p, "port"))
	s.Username = str(p, "username")
	s.Term = str(p, "term")
	s.FontSize = store.Num(num(p, "fontSize"))
	s.FontFamily = str(p, "fontFamily")
	s.ColorScheme = str(p, "colorScheme")
	s.Scrollback = store.Num(num(p, "scrollback"))

	// folderId 是可空指针
	if fid := str(p, "folderId"); fid != "" {
		s.FolderID = &fid
	}

	if auth, ok := p["auth"].(map[string]interface{}); ok {
		s.Auth.Method = str(auth, "method")
		s.Auth.Password = str(auth, "password")
		s.Auth.KeyPath = str(auth, "keyPath")
		s.Auth.PrivateKey = str(auth, "privateKey")
		s.Auth.Passphrase = str(auth, "passphrase")
	}
	return s
}

func folderFromMap(p map[string]interface{}) store.Folder {
	f := store.Folder{}
	f.ID = str(p, "id")
	f.Name = str(p, "name")
	f.Expanded = boolVal(p, "expanded")
	if pid := str(p, "parentId"); pid != "" {
		f.ParentID = &pid
	}
	return f
}

func str(m map[string]interface{}, key string) string {
	if v, ok := m[key].(string); ok {
		return v
	}
	return ""
}

func num(m map[string]interface{}, key string) int {
	switch v := m[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case string:
		n := 0
		for _, c := range v {
			if c >= '0' && c <= '9' {
				n = n*10 + int(c-'0')
			}
		}
		return n
	}
	return 0
}

func boolVal(m map[string]interface{}, key string) bool {
	if v, ok := m[key].(bool); ok {
		return v
	}
	return false
}
