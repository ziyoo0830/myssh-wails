/**
 * 可复用提示词。
 *
 * 为什么单独做：你有多个 profile，同一句「检查一下 xxx」要发给不同 agent 是常态。
 * 存成列表后，面板上每个 agent 都能直接选一条发过去，不用重复手打。
 *
 * 与「快速命令」的区别：
 *   - 提示词 → 发给 agent（走 /api/agents/send，会自动补回车）
 *   - 快速命令 → 打进终端（走 send-keys，适合 shell 命令）
 * 两者都存在 localStorage，key 不同。
 */

const KEY = 'myssh.prompts';
const MAX_PROMPTS = 50;

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    const data = raw ? JSON.parse(raw) : [];
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function save(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX_PROMPTS)));
  } catch {
    /* 隐私模式下写不进去就算了 */
  }
}

/** 全部提示词，按最近使用排序。 */
export function getPrompts() {
  return load().sort((a, b) => (b.usedAt || 0) - (a.usedAt || 0));
}

/**
 * 保存一条提示词。
 * @param {string} text 提示词正文
 * @param {string} [label] 短标题，留空则用正文前 20 字
 */
export function savePrompt(text, label) {
  const body = String(text || '').trim();
  if (!body) return null;
  const list = load();
  const exists = list.find((p) => p.text === body);
  if (exists) {
    exists.label = String(label || exists.label || '').trim() || exists.label;
    exists.usedAt = Date.now();
    save(list);
    return exists;
  }
  const item = {
    id: 'p_' + Math.random().toString(36).slice(2, 8),
    label: String(label || '').trim() || body.slice(0, 20),
    text: body,
    usedAt: Date.now(),
    createdAt: Date.now(),
  };
  save([item, ...list]);
  return item;
}

export function removePrompt(id) {
  save(load().filter((p) => p.id !== id));
}

/** 标记用过（让常用提示词排到前面）。 */
export function touchPrompt(id) {
  const list = load();
  const item = list.find((p) => p.id === id);
  if (item) {
    item.usedAt = Date.now();
    save(list);
  }
}
