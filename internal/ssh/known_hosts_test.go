package ssh

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

/*
 * 主机密钥存储的读写。
 *
 * 主机密钥管理器（Alt+H → 主机密钥）依赖 List/Delete 与连接时用的
 * 是同一个文件；这里同时钉住"删掉后连接时真的查不到"，
 * 避免出现"界面删了、连接时又复活"的割裂。
 */
func TestKnownHostsSaveListDelete(t *testing.T) {
	path := filepath.Join(t.TempDir(), "known_hosts.json")
	f := NewFileKnownHosts(path)

	// 空文件（还不存在）时列表应为空 map，而不是 nil —— 前端直接遍历
	if got := f.List(); got == nil || len(got) != 0 {
		t.Fatalf("空存储 List 期望空 map，得到 %#v", got)
	}

	rec := KnownHost{Fingerprint: "SHA256:abc", KeyType: "ssh-ed25519", AddedAt: 1000}
	if err := f.Save("host:22", rec); err != nil {
		t.Fatalf("Save: %v", err)
	}
	f.Save("other:2222", KnownHost{Fingerprint: "SHA256:def", KeyType: "ssh-rsa", AddedAt: 2000})

	list := f.List()
	if len(list) != 2 {
		t.Fatalf("期望 2 条，得到 %d", len(list))
	}
	if list["host:22"].Fingerprint != "SHA256:abc" || list["host:22"].AddedAt != 1000 {
		t.Fatalf("记录内容不符：%#v", list["host:22"])
	}

	// 落盘内容要与 Electron 版格式一致（version + hosts），否则两版无法共用文件
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读回文件: %v", err)
	}
	var parsed struct {
		Version int                  `json:"version"`
		Hosts   map[string]KnownHost `json:"hosts"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("解析落盘 JSON: %v", err)
	}
	if parsed.Version != 1 {
		t.Fatalf("version 期望 1，得到 %d", parsed.Version)
	}
	if len(parsed.Hosts) != 2 {
		t.Fatalf("落盘 hosts 期望 2 条，得到 %d", len(parsed.Hosts))
	}

	// 删除后连接时查不到（关键：同一文件同一套 load）
	if err := f.Delete("host:22"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, ok := f.Lookup("host:22"); ok {
		t.Fatal("删除后 Lookup 仍命中，说明没写回磁盘")
	}
	if len(f.List()) != 1 {
		t.Fatalf("删除后期望剩 1 条，得到 %d", len(f.List()))
	}

	// 幂等：删不存在的记录不报错，也不改动其它记录
	if err := f.Delete("host:22"); err != nil {
		t.Fatalf("重复删除应幂等，得到错误 %v", err)
	}
	if len(f.List()) != 1 {
		t.Fatal("重复删除把别的记录也弄丢了")
	}
}

// 文件损坏时按空表处理，不能因为读失败就拒绝连接。
func TestKnownHostsCorruptFileTreatedAsEmpty(t *testing.T) {
	path := filepath.Join(t.TempDir(), "known_hosts.json")
	if err := os.WriteFile(path, []byte("{ this is not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	f := NewFileKnownHosts(path)
	if got := f.List(); len(got) != 0 {
		t.Fatalf("坏文件应视为空表，得到 %#v", got)
	}
	// 仍可正常写入
	if err := f.Save("host:22", KnownHost{Fingerprint: "SHA256:x", KeyType: "ssh-rsa"}); err != nil {
		t.Fatalf("坏文件后 Save: %v", err)
	}
	if _, ok := f.Lookup("host:22"); !ok {
		t.Fatal("坏文件覆盖后应能查到新记录")
	}
}
