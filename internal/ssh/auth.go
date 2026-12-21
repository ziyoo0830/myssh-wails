package ssh

// auth.go —— 认证逻辑（迁移自 Electron 版 server/ssh-auth.js）
//
// 这里只负责"把一份认证配置翻译成 x/crypto 能用的 AuthMethod 列表"，
// 不关心连接、不关心窗格。把职责切这么细的原因：
//   - 认证方式是最容易出错、也最需要单独验证的部分（私钥格式、口令、agent）；
//   - 出错时必须在建立 TCP 之前就报错，否则用户会看到"连接超时"这种误导性提示。

import (
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	xssh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
)

// 认证方式名称，取值与 Electron 版保持一致，前后端可以直接复用。
const (
	AuthPassword            = "password"
	AuthPublicKey           = "publickey"
	AuthKeyboardInteractive = "keyboard-interactive"
	AuthAgent               = "agent"
	AuthAuto                = "auto"
)

// AgentPipePath 是 Windows 上 OpenSSH Agent 的默认命名管道。
// 和 Electron 版一样，先看 SSH_AUTH_SOCK；没有的话 Windows 退回这个固定管道，
// 因为微软自带的 ssh-agent 服务不设置 SSH_AUTH_SOCK。
const AgentPipePath = `\\.\pipe\openssh-ssh-agent`

// AuthPlan 是一次认证的产物：可以直接塞进 ssh.ClientConfig.Auth。
type AuthPlan struct {
	// Method 是实际生效的认证方式（auto 会被解析成具体组合）。
	Method string
	// Methods 是按顺序尝试的认证方法。
	Methods []xssh.AuthMethod
	// closer 持有 agent 连接，连接结束时要关掉，否则管道会一直占着。
	closer io.Closer
}

// Close 释放认证阶段占用的资源（主要是 agent 连接）。可重复调用。
func (p *AuthPlan) Close() error {
	if p == nil || p.closer == nil {
		return nil
	}
	err := p.closer.Close()
	p.closer = nil
	return err
}

// NormalizeAuthMethod 把任意输入收敛成合法的认证方式名。
// 非法值一律退回 password —— 和 Node 版 `['password',...].includes() ? : 'password'` 一致。
func NormalizeAuthMethod(method string) string {
	switch strings.ToLower(strings.TrimSpace(method)) {
	case AuthPublicKey, "public-key", "key", "privatekey":
		return AuthPublicKey
	case AuthKeyboardInteractive, "keyboard":
		return AuthKeyboardInteractive
	case AuthAgent, "ssh-agent":
		return AuthAgent
	case AuthAuto:
		return AuthAuto
	default:
		return AuthPassword
	}
}

// BuildAuth 把 AuthConfig 翻译成一组 ssh.AuthMethod。
//
// 与 Node 版的差异（有意为之）：Node 的 auto 实际上只等于"密码 + 键盘交互"，
// 这里扩展成"有私钥就试私钥、有 agent 就试 agent、最后密码/键盘交互"。
// 这样界面上选"自动"时不会因为用户填了密钥却选了密码而莫名失败，
// 失败时的错误文案仍然复用 Node 版的那几句。
func BuildAuth(cfg AuthConfig) (*AuthPlan, error) {
	method := NormalizeAuthMethod(cfg.Method)
	plan := &AuthPlan{Method: method}

	switch method {
	case AuthPublicKey:
		if err := plan.addPublicKey(cfg); err != nil {
			return nil, err
		}
		// Node 版 publickey 分支同时设置 privateKey 和 password，
		// 意思是"密钥没通过就再试密码"。这里保持同样的兜底。
		if cfg.Password != "" {
			plan.Methods = append(plan.Methods, xssh.Password(cfg.Password))
		}

	case AuthAgent:
		if err := plan.addAgent(); err != nil {
			return nil, err
		}

	case AuthKeyboardInteractive:
		// 键盘交互的答案统一用密码回答所有提问，
		// 和 Node 版 `prompts.map(() => password)` 一致。
		plan.Methods = append(plan.Methods, xssh.KeyboardInteractive(keyboardAnswers(cfg.Password)))
		if cfg.Password != "" {
			plan.Methods = append(plan.Methods, xssh.Password(cfg.Password))
		}

	case AuthAuto:
		// 顺序即优先级：密钥 > agent > 密码 > 键盘交互。
		// 私钥配置有问题时不能直接失败（auto 的语义是"尽量连上"），
		// 所以这里忽略错误，只在其它方式也不可用时才报错。
		if cfg.PrivateKey != "" || strings.TrimSpace(cfg.KeyPath) != "" {
			if err := plan.addPublicKey(cfg); err == nil && cfg.Password != "" {
				plan.Methods = append(plan.Methods, xssh.Password(cfg.Password))
			}
		} else {
			if err := plan.addAgent(); err != nil && cfg.Password == "" {
				return nil, err
			}
		}
		if cfg.Password != "" {
			plan.Methods = append(plan.Methods, xssh.Password(cfg.Password))
			plan.Methods = append(plan.Methods, xssh.KeyboardInteractive(keyboardAnswers(cfg.Password)))
		}

	default: // AuthPassword
		plan.Methods = append(plan.Methods, xssh.Password(cfg.Password))
	}

	if len(plan.Methods) == 0 {
		_ = plan.Close()
		return nil, errors.New("没有可用的认证方式，请填写密码或选择私钥文件")
	}
	return plan, nil
}

// addPublicKey 读取并解析私钥，加入认证方法列表。
func (p *AuthPlan) addPublicKey(cfg AuthConfig) error {
	signer, err := LoadSigner(cfg)
	if err != nil {
		return err
	}
	p.Methods = append(p.Methods, xssh.PublicKeys(signer))
	return nil
}

// addAgent 连接本机 ssh-agent，并用它的密钥列表认证。
func (p *AuthPlan) addAgent() error {
	conn, err := dialAgent()
	if err != nil {
		return err
	}
	p.closer = conn
	ag := agent.NewClient(conn)
	// 用回调而不是一次性取 PublicKeys：
	// agent 里的密钥可能在连接期间新增（比如用户在别的终端 ssh-add），
	// 回调方式每次认证都会重新问一遍 agent。
	p.Methods = append(p.Methods, xssh.PublicKeysCallback(ag.Signers))
	return nil
}

// LoadSigner 读取并解析私钥（PEM 或 OpenSSH 格式，可带口令）。
//
// 私钥来源优先级：直接粘贴的内容 > 文件路径。
// 报错文案沿用 Electron 版，方便前端和文档复用。
func LoadSigner(cfg AuthConfig) (xssh.Signer, error) {
	pemBytes, err := readPrivateKey(cfg)
	if err != nil {
		return nil, err
	}
	passphrase := cfg.Passphrase

	// 先当作"没有口令"解析。这一步能覆盖绝大多数未加密的 OpenSSH / PEM 私钥。
	signer, err := xssh.ParsePrivateKey(pemBytes)
	if err == nil {
		return signer, nil
	}

	var missing *xssh.PassphraseMissingError
	if errors.As(err, &missing) {
		if passphrase == "" {
			// 这里不能笼统地说"解析失败"：用户需要知道的是"还差一个口令"。
			return nil, errors.New("私钥已加密，请提供口令")
		}
		s, perr := xssh.ParsePrivateKeyWithPassphrase(pemBytes, []byte(passphrase))
		if perr != nil {
			if errors.Is(perr, x509.IncorrectPasswordError) || isIncorrectPassphrase(perr) {
				return nil, errors.New("私钥口令不正确")
			}
			return nil, errors.New("无法解析私钥文件（请使用 OpenSSH 或 PEM 格式）")
		}
		return s, nil
	}

	// 旧式 PEM（"Proc-Type: 4,ENCRYPTED"）在 x/crypto 里也是 PassphraseMissingError，
	// 但某些变体不会包装成该类型，这里按块头再判断一次。
	if block, _ := pem.Decode(pemBytes); block != nil && x509.IsEncryptedPEMBlock(block) {
		if passphrase == "" {
			return nil, errors.New("私钥已加密，请提供口令")
		}
		der, derr := x509.DecryptPEMBlock(block, []byte(passphrase))
		if derr != nil {
			return nil, errors.New("私钥口令不正确")
		}
		key, kerr := xssh.ParseRawPrivateKey(pem.EncodeToMemory(&pem.Block{Type: block.Type, Bytes: der}))
		if kerr != nil {
			return nil, errors.New("无法解析私钥文件（请使用 OpenSSH 或 PEM 格式）")
		}
		s, serr := xssh.NewSignerFromKey(key)
		if serr != nil {
			return nil, errors.New("无法解析私钥文件（请使用 OpenSSH 或 PEM 格式）")
		}
		return s, nil
	}

	if strings.Contains(err.Error(), "key is not password protected") {
		// 用户填了口令但私钥其实没加密：不该报错，直接用无口令方式解析。
		if s, serr := xssh.ParsePrivateKey(pemBytes); serr == nil {
			return s, nil
		}
	}
	return nil, errors.New("无法解析私钥文件（请使用 OpenSSH 或 PEM 格式）")
}

// readPrivateKey 取出私钥字节。返回的错误文案与 Electron 版一致。
func readPrivateKey(cfg AuthConfig) ([]byte, error) {
	if content := strings.TrimSpace(cfg.PrivateKey); content != "" {
		return []byte(cfg.PrivateKey), nil
	}
	keyPath := strings.TrimSpace(cfg.KeyPath)
	if keyPath == "" {
		return nil, errors.New("公钥认证需要指定私钥文件")
	}
	// 支持 ~/.ssh/id_ed25519 这种写法：Windows 用户从文档里抄路径时很常见。
	expanded := expandHome(keyPath)
	data, err := os.ReadFile(expanded)
	if err != nil {
		return nil, fmt.Errorf("无法读取私钥文件：%s", keyPath)
	}
	return data, nil
}

// expandHome 把开头的 ~ 换成用户主目录。
func expandHome(path string) string {
	if path == "~" || strings.HasPrefix(path, "~/") || strings.HasPrefix(path, `~\`) {
		if home, err := os.UserHomeDir(); err == nil {
			if len(path) <= 2 {
				return home
			}
			return filepath.Join(home, path[2:])
		}
	}
	return path
}

// isIncorrectPassphrase 识别各版本 x/crypto 在口令错误时的不同措辞。
func isIncorrectPassphrase(err error) bool {
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "incorrect password") ||
		strings.Contains(msg, "decryption password incorrect") ||
		strings.Contains(msg, "invalid password")
}

// keyboardAnswers 构造键盘交互的回答函数：所有提问都回答同一个密码。
// 和 Node 版 `prompts.map(() => password)` 完全一致。
func keyboardAnswers(password string) func(name, instruction string, questions []string, echos []bool) ([]string, error) {
	return func(_, _ string, questions []string, _ []bool) ([]string, error) {
		answers := make([]string, len(questions))
		for i := range answers {
			answers[i] = password
		}
		return answers, nil
	}
}

// dialAgent 连接本机 SSH Agent。
//
// 顺序与 Electron 版一致：SSH_AUTH_SOCK 优先，Windows 上再退回 OpenSSH 的命名管道。
// 找不到时给出明确的"未找到 SSH agent"，而不是让用户对着"认证失败"猜。
func dialAgent() (io.ReadWriteCloser, error) {
	if sock := strings.TrimSpace(os.Getenv("SSH_AUTH_SOCK")); sock != "" {
		if conn, err := openAgentSocket(sock); err == nil {
			return conn, nil
		}
	}
	if runtime.GOOS == "windows" {
		if conn, err := openAgentSocket(AgentPipePath); err == nil {
			return conn, nil
		}
	}
	return nil, errors.New("未找到 SSH agent")
}

// openAgentSocket 打开 agent 的通信端点。
// Windows 上是命名管道（os.OpenFile 直接可用），类 Unix 上是 unix socket。
func openAgentSocket(path string) (io.ReadWriteCloser, error) {
	if runtime.GOOS == "windows" || strings.HasPrefix(path, `\\.\pipe\`) {
		f, err := os.OpenFile(path, os.O_RDWR, 0)
		if err != nil {
			return nil, err
		}
		return f, nil
	}
	return net.Dial("unix", path)
}

// AuthAgentAvailable 报告本机是否有可用的 SSH agent。
// 界面可以据此决定"Agent 认证"选项是否置灰，避免用户选了才发现没装。
func AuthAgentAvailable() bool {
	conn, err := dialAgent()
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// AgentKeyCount 返回 agent 里加载的密钥数量，连不上时返回 -1。
// 用于设置页提示"Agent 中有 0 个密钥"这类常见误配置。
func AgentKeyCount() int {
	conn, err := dialAgent()
	if err != nil {
		return -1
	}
	defer conn.Close()
	keys, err := agent.NewClient(conn).List()
	if err != nil {
		return -1
	}
	return len(keys)
}

// PublicKeyFingerprint 计算公钥的 SHA256 指纹（与 known_hosts 记录同一格式）。
// 界面上展示密钥信息、核对服务器指纹时用得到。
func PublicKeyFingerprint(key xssh.PublicKey) string {
	if key == nil {
		return ""
	}
	return xssh.FingerprintSHA256(key)
}

// LoadPublicKeys 解析 authorized_keys 风格的公钥文本，常用于校验用户配置。
func LoadPublicKeys(text string) ([]xssh.PublicKey, error) {
	var keys []xssh.PublicKey
	for {
		key, _, _, rest, err := xssh.ParseAuthorizedKey([]byte(text))
		if err != nil {
			break
		}
		keys = append(keys, key)
		text = string(rest)
	}
	if len(keys) == 0 {
		return nil, errors.New("未找到有效的公钥")
	}
	return keys, nil
}
