//go:build !windows

package store

/*
 * 非 Windows 平台的凭据处理。
 *
 * DPAPI 是 Windows 专有的，其它平台没有等价物（Linux 有
 * libsecret / keyring，但需要额外的系统服务依赖）。
 *
 * 这里保持明文 —— 明确比假装加密更安全：
 * 如果这里假装"加密了"但实际只是 base64，反而会误导用户。
 * 真要跨平台加密，应该单独引入一个带主密码的 KDF 方案。
 */

const dpapiPrefix = "dpapi:"

// EncryptSecret 在非 Windows 平台原样返回（不加密）。
func EncryptSecret(plain string) string { return plain }

// DecryptSecret 在非 Windows 平台原样返回。
func DecryptSecret(stored string) string { return stored }

// IsEncrypted 在非 Windows 平台永远返回 false。
func IsEncrypted(stored string) bool { return false }
