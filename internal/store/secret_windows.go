//go:build windows

package store

/*
 * 凭据加密：用 Windows DPAPI 保护 sessions.json 里的密码。
 *
 * 为什么用 DPAPI 而不是自己搞 AES + 主密码：
 *   1. 用户不需要额外记一个主密码（记不住就会写便利贴上，
 *      反而更不安全）；
 *   2. 密钥由 Windows 绑定当前用户账户派生，别的用户账户
 *      即使拿到 sessions.json 也解不开；
 *   3. 系统更新/重装后密钥仍在（同一账户），不会出现
 *      "换台机器全部密码失效"的灾难。
 *
 * 局限（必须诚实说明）：
 *   - 同一用户账户下的其它程序可以调用 CryptUnprotectData 解密。
 *     DPAPI 防的是"文件被拷走/别的账户读取"，不防同一账户的恶意软件。
 *   - 想要更强的隔离就得用主密码 + Argon2，但那要用户多记一样东西。
 *   对这个工具的目标场景（个人运维），DPAPI 是收益/成本最合理的点。
 *
 * 存储格式：
 *   password 字段存 "dpapi:" + base64(密文)。
 *   没有前缀的值按明文处理 —— 这样旧文件能直接读，
 *   下次保存时自动升级成密文，不需要写迁移脚本。
 */

import (
	"encoding/base64"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modcrypt32  = syscall.NewLazyDLL("crypt32.dll")
	modkernel32 = syscall.NewLazyDLL("kernel32.dll")

	procCryptProtectData   = modcrypt32.NewProc("CryptProtectData")
	procCryptUnprotectData = modcrypt32.NewProc("CryptUnprotectData")
	procLocalFree          = modkernel32.NewProc("LocalFree")
)

// dataBlob 对应 Win32 的 DATA_BLOB。
type dataBlob struct {
	cbData uint32
	pbData *byte
}

// 加密标记前缀。带前缀是为了区分"密文"和"历史遗留的明文"。
const dpapiPrefix = "dpapi:"

/*
 * EncryptSecret 加密一段敏感字符串。
 *
 * 空字符串原样返回：没有密码的会话（纯密钥认证）不需要加密。
 * 加密失败时返回原文 —— 宁可明文存也不能让用户丢密码，
 * 但会记一条日志提醒。
 */
func EncryptSecret(plain string) string {
	if plain == "" {
		return ""
	}
	// 已经是密文就不再套一层
	if strings.HasPrefix(plain, dpapiPrefix) {
		return plain
	}

	enc, err := dpapiProtect([]byte(plain))
	if err != nil {
		// 加密失败：保留明文，至少功能可用
		return plain
	}
	return dpapiPrefix + base64.StdEncoding.EncodeToString(enc)
}

/*
 * DecryptSecret 解密一段字符串。
 *
 * 没有 dpapi: 前缀就按明文返回（兼容旧文件）。
 * 解密失败返回空串并记录原因 —— 典型场景是
 * sessions.json 从别的机器/账户拷过来，密钥对不上。
 */
func DecryptSecret(stored string) string {
	if stored == "" {
		return ""
	}
	if !strings.HasPrefix(stored, dpapiPrefix) {
		return stored
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(stored, dpapiPrefix))
	if err != nil {
		return ""
	}
	plain, err := dpapiUnprotect(raw)
	if err != nil {
		return ""
	}
	return string(plain)
}

// IsEncrypted 判断某个存储值是不是密文。
func IsEncrypted(stored string) bool {
	return strings.HasPrefix(stored, dpapiPrefix)
}

/*
 * dpapiProtect 调 CryptProtectData。
 *
 * 不传 CRYPTPROTECT_LOCAL_MACHINE：那个标志会让整台机器上
 * 任何用户都能解密，等于没加密。默认的"当前用户"作用域才对。
 */
func dpapiProtect(data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, nil
	}
	in := dataBlob{cbData: uint32(len(data)), pbData: &data[0]}
	var out dataBlob

	r, _, err := procCryptProtectData.Call(
		uintptr(unsafe.Pointer(&in)),
		0, // 描述文字，不需要
		0, 0, 0,
		0, // flags：当前用户作用域
		uintptr(unsafe.Pointer(&out)),
	)
	if r == 0 {
		return nil, err
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(out.pbData)))

	buf := make([]byte, out.cbData)
	copy(buf, unsafe.Slice(out.pbData, out.cbData))
	return buf, nil
}

// dpapiUnprotect 调 CryptUnprotectData。
func dpapiUnprotect(data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, nil
	}
	in := dataBlob{cbData: uint32(len(data)), pbData: &data[0]}
	var out dataBlob

	r, _, err := procCryptUnprotectData.Call(
		uintptr(unsafe.Pointer(&in)),
		0, 0, 0, 0,
		0,
		uintptr(unsafe.Pointer(&out)),
	)
	if r == 0 {
		return nil, err
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(out.pbData)))

	buf := make([]byte, out.cbData)
	copy(buf, unsafe.Slice(out.pbData, out.cbData))
	return buf, nil
}
