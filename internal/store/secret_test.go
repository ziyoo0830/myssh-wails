package store

/*
 * 凭据加密的往返测试。
 *
 * 验证：
 *   1. 加密后解密能拿回原文
 *   2. 密文带 dpapi: 前缀，且不是原文
 *   3. 旧明文能直接读（向后兼容）
 *   4. SaveSessions 落盘的是密文，LoadSessions 读出的是明文
 */

import (
	"os"
	"strings"
	"testing"
)

func TestSecretRoundTrip(t *testing.T) {
	cases := []string{
		"hunter2",
		"p@ss w0rd!",
		"中文密码",
		"a",
		strings.Repeat("x", 500),
	}

	for _, plain := range cases {
		enc := EncryptSecret(plain)
		if enc == plain {
			t.Errorf("加密后应与原文不同: %q", plain)
			continue
		}
		if !strings.HasPrefix(enc, "dpapi:") {
			t.Errorf("密文应带 dpapi: 前缀，实际 %q", enc[:min(20, len(enc))])
		}
		back := DecryptSecret(enc)
		if back != plain {
			t.Errorf("往返不一致: 原文 %q -> 解密 %q", plain, back)
		}
	}

	// 空串不加密
	if EncryptSecret("") != "" {
		t.Error("空串应原样返回")
	}
	// 已加密的不重复加密
	once := EncryptSecret("abc")
	twice := EncryptSecret(once)
	if once != twice {
		t.Error("重复加密应幂等")
	}
	// 旧明文直接可读
	if DecryptSecret("legacy-plain") != "legacy-plain" {
		t.Error("无前缀的旧明文应原样返回")
	}
}

func TestSaveSessionsEncrypts(t *testing.T) {
	// 备份现有文件
	path := SessionsPath()
	orig, _ := os.ReadFile(path)
	defer func() {
		if orig != nil {
			_ = os.WriteFile(path, orig, 0644)
		}
	}()

	secret := "test-secret-" + strings.Repeat("z", 8)
	data := Data{
		Version: 1,
		Sessions: []Session{
			{
				ID:   NewSessionID(),
				Name: "dpapi-test",
				Host: "127.0.0.1",
				Port: 22,
				Auth: Auth{Method: "password", Password: secret},
			},
		},
	}

	if _, err := SaveSessions(data); err != nil {
		t.Fatalf("SaveSessions: %v", err)
	}

	// 磁盘上不能出现明文
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读文件: %v", err)
	}
	if strings.Contains(string(raw), secret) {
		t.Error("sessions.json 里出现了明文密码！加密没生效")
	}
	if !strings.Contains(string(raw), "dpapi:") {
		t.Error("sessions.json 里没有 dpapi: 标记")
	}

	// 读回来应该是明文
	back := LoadSessions()
	var found bool
	for _, s := range back.Sessions {
		if s.Name == "dpapi-test" {
			found = true
			if s.Auth.Password != secret {
				t.Errorf("解密后的密码不对: %q", s.Auth.Password)
			}
		}
	}
	if !found {
		t.Fatal("没读到刚保存的会话")
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
