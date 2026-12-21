/**
 * Agent 活动状态判定。
 *
 * 思路参考 herdr2 / t3code 这类终端 agent 工作台：它们不靠单一正则，
 * 而是把「终端画面 + 进程 CPU + 输出变化」三路信号合起来判断：
 *
 *   - 画面里出现明确的等待提问（y/n、approve、press enter） → 等待输入
 *   - 画面出现 Traceback / Error / 退出码异常          → 异常
 *   - CPU 占用 >= 阈值，或画面在两次轮询之间发生变化      → 工作中
 *   - 画面停在 shell / agent 提示符且一段时间没有新输出   → 空闲（= 干完了）
 *
 * 状态只在真正发生跃迁时产生事件，用来触发提示与未读标记。
 */

export const STATE_LABEL = {
  working: '工作中',
  idle: '空闲',
  done: '已完成',
  blocked: '等待输入',
  errored: '异常',
  offline: '未启动',
};

export const STATE_ICON = {
  working: 'bolt',
  idle: 'monitor',
  done: 'check',
  blocked: 'warning',
  errored: 'close',
  offline: 'info',
};

/** 需要人介入的状态：会打未读标记 + 弹通知 */
export const ALERT_STATES = new Set(['blocked', 'errored', 'done']);

const ERROR_RE = [
  /Traceback \(most recent call last\)/i,
  /\b(FATAL|Fatal error|Unhandled exception|panic:)\b/,
  /\bError:\s*\S/,
  /\bexit code [1-9]\d*\b/i,
  /命令未找到|No such file or directory|Permission denied/i,
];

const BLOCKED_RE = [
  /\(\s*[yn]\s*\/\s*[yn]\s*\)/i,
  /\[\s*[yY]\s*\/\s*[nN]\s*\]/,
  /(Do you want to|Would you like to|Shall I|Allow|Approve|Continue\?|Overwrite\?)/i,
  /(继续|确认|是否)[^\n]{0,12}[?？]\s*$/,
  /press\s+(any key|enter)/i,
  /⏵⏵\s*accept edits/i,
  // hermes 的确认框（实测）：▸ 确认执行吗？/ 1. 确认执行 / ↑/↓ 选择 / Tab 下一个问题
  /确认执行吗/,
  // hermes 的澄清提问（实测）：? 澄清：… / ❓ Clarify …
  /❓\s*Clarify/,
  /澄清[：:]/,
  /^\s*[?？]\s*❯/m,
  /↑\s*\/\s*↓\s*选择/,
  /Tab\s*下一个问题/,
  /^\s*[❯›]?\s*\d+\.\s*(确认|取消)/m,
];

const WORKING_RE = [
  /[\u2800-\u28FF]/,                    // 盲文点阵转圈：hermes 干活时的 spinner
  /(反思|思考|执行|运行|生成|分析)\.{2,}/,   // “反思...” 这类进行中文案
  /输入以引导本轮/,                        // 干活时才有的输入提示
  /\b(esc to interrupt|press esc to stop)\b/i,
  /·\s*\d+s\s*─/,                       // 标题行里的计时
  /\b(thinking|working|running|processing|generating)\b/i,
  /(正在|执行中|思考中|运行中)/,
];

/** 明确的「回到输入状态」标志：看到它就直接判空闲（优先于任何工作信号） */
const IDLE_RE = [
  /❯\s*输入\s*\/\s*浏览命令/,              // hermes 的提示符
  /agent\d*\s*❯/,                          // hermes 输入框（用户已经在打字也算空闲）
  /❯\s*输入以引导本轮/,                      // 反例：这是干活中的提示
];

/** shell / agent 提示符：以 $ # ❯ > 结尾，且整行很短 */
const PROMPT_RE = [
  /^[\w.@:/~-]*[$#]\s*$/,
  /^\s*[❯›>]\s*$/,
  /^\s*⏵⏵.*$/,
  /^\s*(hermes|agent\d*)\s*[>›]\s*$/i,
];

function lastNonEmptyLines(preview, n = 6) {
  return String(preview || '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.length)
    .slice(-n);
}

function tailIsPrompt(preview) {
  const lines = lastNonEmptyLines(preview, 4);
  if (!lines.length) return false;
  return lines.some((line) => {
    // 干活中的“输入以引导本轮”不是提示符
    if (/输入以引导本轮/.test(line)) return false;
    return IDLE_RE.some((re) => re.test(line)) || PROMPT_RE.some((re) => re.test(line));
  });
}

/**
 * 单次分类。返回 { state, reason }。
 * @param {{preview:string, cpu:number, running:boolean, changed:boolean, prevState:string}} input
 */
export function classify(input) {
  const { preview = '', cpu = 0, running = true, changed = false, prevState = '' } = input || {};
  if (!running) return { state: 'offline', reason: '没有 tmux 会话' };

  const tail = lastNonEmptyLines(preview, 6).join('\n');
  if (!tail.trim()) return { state: running ? 'idle' : 'offline', reason: '画面为空' };

  // 1) 异常优先：明确的报错
  if (ERROR_RE.some((re) => re.test(tail))) return { state: 'errored', reason: '画面出现报错' };

  // 2) 等待输入：出现提问式提示
  if (BLOCKED_RE.some((re) => re.test(tail)) && !WORKING_RE.some((re) => /esc to interrupt/i.test(tail))) {
    return { state: 'blocked', reason: '等待确认' };
  }

  /*
   * 3) 画面已经回到输入状态。
   *
   * 这里要区分两种「停在提示符」：
   *   - 上一轮在 working，现在停了 → 这一轮干完了 = done
   *   - 上一轮本来就空闲 → 还是 idle
   * 「完成」和「空闲」必须是两个状态，否则用户看不出"刚干完"和"一直闲着"。
   *
   * 注意：长时间命令（比如跑一个 10 分钟的脚本）画面也会像停在提示符，
   * 所以这个分支只有在上一轮确实是 working 时才判 done，且 CPU 要降下来。
   */
  if (tailIsPrompt(preview)) {
    const wasBusy = prevState === 'working';
    if (wasBusy && Number(cpu) < 1) return { state: 'done', reason: '这一轮干完了' };
    return { state: 'idle', reason: '回到提示符' };
  }

  // 4) 工作中：CPU 在跑，或有明确的进行中标记，或画面有变化
  if (Number(cpu) >= 1) return { state: 'working', reason: '进程占用 CPU' };
  if (WORKING_RE.some((re) => re.test(tail))) return { state: 'working', reason: '画面显示进行中' };
  if (changed) return { state: 'working', reason: '有新输出' };

  return { state: 'idle', reason: '没有新输出' };
}

/**
 * 每个 agent 一个 tracker，负责：
 *   - 记住上一次状态和画面，算出「有没有新输出」
 *   - 把状态跃迁变成事件（started / finished / blocked / errored）
 */
/**
 * 「安静轮次」判定。
 *
 * 多个 agent 同时跑时，一个只回了「OK」「Done」也算干完了，通知会连着弹。
 * 合并通知解决「弹太多」，这里解决「这条根本不该弹」：
 * 输出没有实质内容时，事件降级为 finished-quiet，面板照常归档，但不发通知。
 *
 * 判定为「没有实质内容」的情况：
 *   - 去掉提示符后基本是空的
 *   - 只有极短的应答（OK / Done / 好的 / 完成 等）
 *   - 有效行数少于 2 行且总长很短
 */
const QUIET_SHORT_RE = /^(ok|okay|done|yes|no|finished|success|好的|完成|已处理|收到|已确认)[.!。！\s]*$/i;

export function isQuietOutput(preview) {
  const text = String(preview || '');
  // 去掉 shell 提示符行（形如 user@host:~$ ）
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^\S+@\S+.*[$#❯›>]\s*$/.test(l));
  if (!lines.length) return true;
  const joined = lines.join('\n').trim();
  if (!joined) return true;
  /*
   * 去掉提示符前缀后再看最后一行是不是"就一句应答"。
   * 例如 "y3138@debian13:~$ OK" → 去掉 "y3138@debian13:~$ " 后剩 "OK"。
   */
  const last = lines[lines.length - 1].replace(/^\S+@\S+.*?[$#❯›>]\s*/, '').trim();
  if (QUIET_SHORT_RE.test(last)) return true;
  /*
   * 单行、无空格、纯 ASCII、极短 → 当作安静的应答（如 "OK."、"1"、"y"）。
   * 中文短句（「已部署到测试机」）通常是有信息的，不算安静。
   */
  if (lines.length === 1 && joined.length <= 12 && /^[\x20-\x7E]+$/.test(joined) && !/\s/.test(joined)) {
    return true;
  }
  return false;
}

export function createTracker() {
  const entries = new Map();

  return {
    /** 更新并返回带状态与事件的结果 */
    update(agents, now = Date.now()) {
      const events = [];
      const result = (agents || []).map((agent) => {
        const prev = entries.get(agent.name) || null;
        const changed = prev ? prev.preview !== agent.preview : false;
        const { state, reason } = classify({
          preview: agent.preview,
          cpu: agent.cpu,
          running: agent.running,
          changed,
          // 上一轮状态：用来区分「刚干完」和「一直闲着」
          prevState: prev ? prev.state : '',
        });

        const before = prev ? prev.state : null;
        const entry = prev || { state, since: now, preview: agent.preview };
        if (state !== entry.state) {
          entry.state = state;
          entry.since = now;
        }
        entry.preview = agent.preview;
        entries.set(agent.name, entry);
        if (before && before !== state) {
          if (state === 'working') events.push({ name: agent.name, kind: 'started', state, reason });
          else if (state === 'done' && before === 'working') {
            /*
             * 这一轮干完了。done 是独立状态（不是 idle）：
             * 用户要能区分「刚跑完」和「一直闲着」。
             * 输出没实质内容时降级为 finished-quiet，不弹通知。
             */
            const quiet = isQuietOutput(agent.preview);
            events.push({
              name: agent.name,
              kind: quiet ? 'finished-quiet' : 'finished',
              state,
              reason,
            });
          } else if (state === 'idle' && before === 'working') {
            /*
             * 安静轮次降级为 finished-quiet：面板照常归档，但不弹通知。
             * 判断依据是这一轮的输出有没有实质内容。
             */
            const quiet = isQuietOutput(agent.preview);
            events.push({
              name: agent.name,
              kind: quiet ? 'finished-quiet' : 'finished',
              state,
              reason,
            });
          }
          else if (state === 'blocked') events.push({ name: agent.name, kind: 'blocked', state, reason });
          else if (state === 'errored') events.push({ name: agent.name, kind: 'errored', state, reason });
        }

        return {
          ...agent,
          state,
          reason,
          changed,
          since: entry.since,
          elapsed: now - entry.since,
        };
      });
      return { agents: result, events };
    },

    /** 只读快照（用于渲染时间等） */
    snapshot() {
      return entries;
    },
  };
}

/** 去掉 TUI 的边框、转圈和提示符号，留出正文 */
/** 只去掉盒子边框，保留 `❯` 这类选择标记（解析选项要用） */
function stripBox(line) {
  return String(line || '')
    .replace(/^[\s│╭╮╰╯├┤┌┐└┘─┬┴┼]+/, '')
    .replace(/[\s│╭╮╰╯├┤┌┐└┘─┬┴┼]+$/, '');
}

function cleanBox(line) {
  return String(line || '')
    .replace(/^[\s│╭╮╰╯├┤┌┐└┘─┬┴┼]+/, '')
    .replace(/[\s│╭╮╰╯├┤┌┐└┘─┬┴┼]+$/, '')
    .replace(/^[\u2800-\u28FF]\s*/, '')
    .replace(/^[?？❓▸❯›⏵]\s*/, '')
    .trim();
}

/**
 * 从 blocked 画面里提炼「它在问什么」，给面板一行摘要用。
 *
 * hermes 实测有两种形态：
 *   1) 编号确认框：`▸ 确认执行吗？将运行：…` + `❯ 1. 确认执行`
 *   2) 澄清提问：  `? 澄清：确认执行 … 吗？ → 确认，执行` + `❓ Clarify …`
 * 画面底部还有状态栏（`☤ … 上下文 …`），必须剔掉，否则摘要会混进乱码。
 */
function isChrome(text) {
  if (!text) return true;
  if (/^[\u2800-\u28FF]/.test(text)) return true; // 盲文点阵转圈
  if (/^[☤✻✽✶◉⏲⏱]/.test(text)) return true;
  if (/^─{3,}/.test(text)) return true;
  if (/输入以引导本轮|Tab\s*排到之后|上下文 --|sensenova|flash-lite/i.test(text)) return true;
  if (/^↑\s*\/\s*↓|Tab\s*下一个问题/.test(text)) return true;
  return false;
}

export function extractQuestion(preview) {
  const lines = String(preview || '').split('\n');
  const start = lines.findIndex((l) =>
    /❓|澄清[：:]|确认执行吗|Do you want|Would you like|Continue\?/i.test(l)
  );
  if (start < 0) return '';
  const parts = [];
  for (let i = start; i < lines.length && i < start + 10; i += 1) {
    let text = cleanBox(lines[i]);
    if (isChrome(text)) {
      // 已经在收集了才遇到状态栏 → 问题到此结束
      if (parts.length) break;
      continue;
    }
    // 选项列表开始就不要了
    if (/^\d+\.\s/.test(text)) break;
    text = text
      .replace(/^[?？]\s*澄清[：:]\s*/, '')
      .replace(/^❓\s*Clarify\s*/, '')
      .replace(/\s+\d+(\.\d+)?s\s*$/, '') // 去掉尾部计时
      .trim();
    // 只剩一个提示符（`? ❯` 清掉后剩 `❯`）就不要了
    if (/^[?？❯›>❓\s]*$/.test(text)) continue;
    if (!text) continue;
    parts.push(text);
    if (parts.join(' ').length > 140) break;
  }
  return parts.join(' ').replace(/\s+/g, ' ').slice(0, 160);
}

/**
 * 从 blocked 画面里解析选项列表，用于「一键审批」按钮。
 * 例：[{ index: 1, label: '确认执行', selected: true }, { index: 2, label: '取消', selected: false }]
 */
export function extractChoices(preview) {
  const out = [];
  const seen = new Set();
  for (const raw of String(preview || '').split('\n')) {
    // 选项行常带边框：`│ ❯ 1. 确认，执行 (Recommended)  │`
    const line = stripBox(raw);
    const m = line.match(/^([❯›>]?)\s*(\d+)\.\s+(.+?)\s*$/);
    if (!m) continue;
    const index = Number(m[2]);
    if (!Number.isFinite(index) || index < 1 || index > 9 || seen.has(index)) continue;
    const label = m[3].replace(/[│|]+\s*$/, '').replace(/\(Recommended\)/i, '').trim();
    if (!label) continue;
    seen.add(index);
    out.push({ index, label: label.slice(0, 40), selected: m[1] === '❯' || m[1] === '›' || m[1] === '>' });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** 相对时间：刚刚 / 3 分钟前 / 2 小时前 */
export function formatAgo(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 15000) return '刚刚';
  const s = Math.round(n / 1000);
  if (s < 60) return `${s} 秒前`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}
