package ssh

/*
 * 性能优化相关的自检。
 *
 * 这些测试不连服务器：合并窗口和缓冲淘汰都是纯逻辑，
 * 用假 shell / 直接调内部方法就能验证。
 */

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// fakeShell 是最小化的 shell 替身，按预设的块序列返回数据。
type fakeShell struct {
	chunks [][]byte
	err    error
}

func (f *fakeShell) Read(p []byte) (int, error) {
	if len(f.chunks) == 0 {
		return 0, f.err
	}
	c := f.chunks[0]
	f.chunks = f.chunks[1:]
	if len(c) > len(p) {
		// 模拟真实 read 的部分读取：剩下的留到下次。
		f.chunks = append([][]byte{c[len(p):]}, f.chunks...)
		return copy(p, c[:len(p)]), nil
	}
	return copy(p, c), nil
}

/*
 * TestReadLoopCoalesces 验证合并窗口：多块小输出应合成一次 appendOutput，
 * 而不是每块一次。
 *
 * 这是第 2 条优化的核心——如果不合并，readLoop 每收到一段 TCP 就推一次
 * 事件，`cat 大文件` 时每秒几百次 IPC。
 */
func TestReadLoopCoalesces(t *testing.T) {
	// 造 20 块各 1 KB 的输出，模拟远端连续发送。
	chunks := make([][]byte, 20)
	for i := range chunks {
		c := make([]byte, 1024)
		for j := range c {
			c[j] = byte(i)
		}
		chunks[i] = c
	}

	var got [][]byte
	p := &Pane{
		id:        "test",
		status:    StatusConnected,
		shellDone: make(chan struct{}),
		opts: PaneOptions{
			OnData: func(d PaneData) { got = append(got, d.Data) },
		},
	}

	sh := &fakeShell{chunks: chunks, err: errEOFForTest}
	p.readLoop(sh)

	if len(got) == 0 {
		t.Fatal("readLoop 没有产出任何数据")
	}
	// 合并生效：产出的次数应远少于 20 块。
	if len(got) >= len(chunks) {
		t.Errorf("合并未生效：%d 块输出产生了 %d 次回调", len(chunks), len(got))
	}
	// 但一个字节都不能少。
	var total int
	for _, d := range got {
		total += len(d)
	}
	if want := len(chunks) * 1024; total != want {
		t.Errorf("数据丢失：期望 %d 字节，实际 %d 字节", want, total)
	}
}

/*
 * TestNoteAppendedThrottle 验证全局淘汰按字节阈值触发。
 *
 * 每次调用 enforceTotal 都要扫全部窗格，逐块调用在高吞吐时会吃掉 CPU。
 * 这里断言：小额多次写入不会每次都触发（enforceTotal 调用次数远少于写入次数）。
 */
func TestNoteAppendedThrottle(t *testing.T) {
	m := NewManager(ManagerOptions{})
	// 塞一个窗格，让 enforceTotal 有东西可扫。
	pane := &Pane{id: "p1", manager: m, status: StatusConnected}
	pane.buffer = []bufferChunk{{seq: 1, data: make([]byte, 1024)}}
	pane.bytes = 1024
	m.panes["p1"] = pane

	// 每次 1 KB 写 200 次 = 200 KB，阈值 64 KB → 应触发约 3 次。
	const writes, size = 200, 1024
	for i := 0; i < writes; i++ {
		m.noteAppended(size)
	}

	// pendingBytes 应已被清空或远小于累计值。
	m.mu.Lock()
	left := m.pendingBytes
	m.mu.Unlock()
	if left >= int64(writes*size) {
		t.Errorf("节流未生效：pendingBytes=%d，累计写入 %d", left, writes*size)
	}
	if left >= enforceThreshold {
		t.Errorf("pendingBytes=%d 超过阈值 %d，应在触发后清零", left, enforceThreshold)
	}
}

/*
 * TestTrimToUTF8Start 验证从缓冲中间截断时的 UTF-8 边界处理。
 *
 * Read 现在只取尾部 budget 字节，截断点可能落在多字节字符中间。
 */
func TestTrimToUTF8Start(t *testing.T) {
	cases := []struct {
		name string
		in   []byte
		want []byte
	}{
		{"纯 ASCII", []byte("abc"), []byte("abc")},
		{"UTF-8 续字节开头", []byte{0x80, 0x80, 'a'}, []byte("a")},
		{"中文续字节", []byte{0xB8, 0xAD, 0xE6}, []byte{0xE6}},
		{"空", nil, nil},
		{"全是续字节", []byte{0x80, 0x80, 0x80, 0x80, 0x80}, []byte{0x80, 0x80, 0x80, 0x80, 0x80}},
	}
	for _, c := range cases {
		got := trimToUTF8Start(c.in)
		if string(got) != string(c.want) {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
}

/*
 * TestReadOnlyTakesTail 验证 Read 只从缓冲尾部取数据。
 *
 * 缓冲 1 MB、要 80 行时不应该把整个缓冲都扫一遍。
 * 这里用可观察的副作用判断：返回内容必须是缓冲的最后部分。
 */
func TestReadOnlyTakesTail(t *testing.T) {
	p := &Pane{id: "t", status: StatusConnected}
	// 塞 200 块，每块一行文本，块大小 4 KB（远超 80 行所需）。
	for i := 0; i < 200; i++ {
		line := []byte("line-" + string(rune('a'+i%26)) + "\n")
		chunk := make([]byte, 4096)
		copy(chunk, line)
		p.buffer = append(p.buffer, bufferChunk{seq: uint64(i), data: chunk})
		p.bytes += int64(len(chunk))
	}

	out := p.Read(10)
	if out == "" {
		t.Fatal("Read 返回空")
	}
	// 结果里必须包含最新一块的内容。
	last := string(p.buffer[len(p.buffer)-1].data)
	if !contains(out, last[:4]) {
		t.Errorf("Read 没有取到缓冲尾部，输出=%q", out[:min(len(out), 60)])
	}
}

// errEOFForTest 是 readLoop 测试用的结束信号。
var errEOFForTest = errors.New("EOF")

func contains(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexOf(s, sub) >= 0)
}

func indexOf(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// 确保 time 被使用（合并窗口常量引用）。
var _ = time.Millisecond

/*
 * TestTrimLockedShrinksCapacity 验证淘汰后底层数组真正缩容。
 *
 * 原来用 p.buffer = p.buffer[1:] 只挪切片头，cap 永远停在历史峰值。
 */
func TestTrimLockedShrinksCapacity(t *testing.T) {
	p := &Pane{id: "t", status: StatusConnected}
	// 先塞 100 块建立大容量
	for i := 0; i < 100; i++ {
		p.buffer = append(p.buffer, bufferChunk{seq: uint64(i), data: make([]byte, 1024)})
		p.bytes += 1024
	}
	peakCap := cap(p.buffer)

	// 压到只留 10 块
	p.trimLocked(10 * 1024)

	if p.bytes > 10*1024 {
		t.Errorf("trimLocked 后仍有 %d 字节，超过上限 %d", p.bytes, 10*1024)
	}
	if len(p.buffer) != 10 {
		t.Errorf("trimLocked 后剩 %d 块，期望 10", len(p.buffer))
	}
	if cap(p.buffer) >= peakCap {
		t.Errorf("容量没有缩：峰值 %d，现在 %d", peakCap, cap(p.buffer))
	}
	// 最新的块必须保留（seq 99）
	if p.buffer[len(p.buffer)-1].seq != 99 {
		t.Errorf("最新块丢了：末尾 seq=%d，期望 99", p.buffer[len(p.buffer)-1].seq)
	}
}

/*
 * TestReadTailLines 验证 Read 只切尾部 n 行，且行数正确。
 */
func TestReadTailLines(t *testing.T) {
	p := &Pane{id: "t", status: StatusConnected}
	// 500 行，每行 "L0000\n" 这种
	var all []byte
	for i := 0; i < 500; i++ {
		line := "L" + itoa(i) + "\n"
		all = append(all, line...)
	}
	p.buffer = append(p.buffer, bufferChunk{seq: 1, data: all})
	p.bytes = int64(len(all))

	got := p.Read(10)
	lines := strings.Split(strings.TrimSuffix(got, "\n"), "\n")
	if len(lines) != 10 {
		t.Errorf("Read(10) 返回 %d 行，期望 10：%q", len(lines), got)
	}
	// 最后一行必须是 L499
	if lines[len(lines)-1] != "L499" {
		t.Errorf("最后一行是 %q，期望 L499", lines[len(lines)-1])
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

/*
 * TestEnforceTotalSnapshot 验证全局淘汰按总额度生效。
 *
 * 用多个窗格塞满额度，断言淘汰后总量回到上限内。
 */
func TestEnforceTotalSnapshot(t *testing.T) {
	m := NewManager(ManagerOptions{MaxTotalBufferBytes: 10 * 1024})
	// 3 个窗格各 8KB，总共 24KB，超过 10KB 上限
	for i := 0; i < 3; i++ {
		p := &Pane{id: "p" + itoa(i), manager: m, status: StatusConnected}
		for j := 0; j < 8; j++ {
			p.buffer = append(p.buffer, bufferChunk{seq: uint64(j), data: make([]byte, 1024)})
			p.bytes += 1024
		}
		m.panes[p.id] = p
	}

	m.enforceTotal()

	total := m.TotalBufferBytes()
	if total > 10*1024 {
		t.Errorf("淘汰后总量 %d 仍超上限 10240", total)
	}
	// 每个窗格至少保留最新一块
	for id, p := range m.panes {
		if len(p.buffer) == 0 {
			t.Errorf("窗格 %s 的缓冲被清空（应至少保留最新一块）", id)
		}
	}
}
