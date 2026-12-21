/**
 * Herdr-style agent detection for MySSH.
 *
 * Herdr reads the *live bottom* of each pane (not the scrollback) and applies
 * per-agent rules to decide whether the agent is idle, working or blocked.
 * We do the same here on the xterm buffer, plus a small transition layer that
 * turns "working -> idle" into "done" until the pane is viewed.
 *
 * This module is dependency-free so it can also be unit-tested in Node.
 */

export const STATE_LABEL = {
  idle: '空闲',
  working: '工作中',
  blocked: '等待',
  done: '完成',
  unknown: '未知',
};

export const STATE_COLOR = {
  idle: '#21a344',
  working: '#e6a817',
  blocked: '#d63b2f',
  done: '#2f7cd6',
  unknown: '#9aa4ad',
};

/** Friendly display names, keyed by the `kind` ids returned by detectScreen. */
const AGENT_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  copilot: 'GitHub Copilot CLI',
  cursor: 'Cursor Agent CLI',
  // Alias: the server-side process probe reports `cursor-agent`.
  'cursor-agent': 'Cursor Agent CLI',
  opencode: 'OpenCode',
  pi: 'Pi',
  droid: 'Droid',
  devin: 'Devin CLI',
  kimi: 'Kimi Code CLI',
  kilo: 'Kilo Code CLI',
  hermes: 'Hermes Agent',
  qoder: 'Qoder CLI',
  qwen: 'Qwen Code',
  letta: 'Letta Code',
  grok: 'Grok CLI',
  antigravity: 'Antigravity CLI',
  amp: 'Amp',
  kiro: 'Kiro CLI',
  maki: 'Maki',
  gemini: 'Gemini CLI',
  cline: 'Cline',
  aider: 'Aider',
  goose: 'Goose',
  dsh: 'DeepSeek Harness',
  generic: 'Agent',
};

/* ------------------------------------------------------------------ */
/* agent identification                                                */
/* ------------------------------------------------------------------ */

/**
 * Ordered from most to least specific: the first rule that matches wins.
 * Markers stay conservative on purpose (a product name in the terminal title
 * or a distinctive banner), because we only see the live screen and must not
 * turn ordinary shell output into an "agent".
 *
 * `titleOnly` rules are for very short names (`pi`, `amp`): they only look at
 * the OSC 0/2 title, so an output line that merely says "amp" cannot name an
 * agent.
 */
const KIND_RULES = [
  { kind: 'claude', re: /claude code|\bclaude\b/ },
  { kind: 'codex', re: /openai codex|\bcodex\b/ },
  { kind: 'copilot', re: /github copilot|\bcopilot\b/ },
  { kind: 'cursor', re: /cursor[- ]agent/ },
  { kind: 'opencode', re: /\bopencode\b/ },
  { kind: 'pi', re: /pi coding agent/ },
  { kind: 'pi', re: /^\s*pi\b/, titleOnly: true },
  { kind: 'droid', re: /\bdroid\b/ },
  { kind: 'devin', re: /\bdevin\b/ },
  { kind: 'kimi', re: /kimi code|\bkimi\b/ },
  { kind: 'kilo', re: /kilo code|\bkilo\b/ },
  { kind: 'hermes', re: /hermes agent|\bhermes\b/ },
  { kind: 'qoder', re: /\bqoder\b/ },
  { kind: 'qwen', re: /qwen code|\bqwen\b/ },
  { kind: 'letta', re: /letta code|\bletta\b/ },
  { kind: 'grok', re: /grok cli|\bgrok\b/ },
  { kind: 'antigravity', re: /\bantigravity\b/ },
  { kind: 'amp', re: /ampcode|amp cli|amp agent/ },
  { kind: 'amp', re: /^\s*amp\b/, titleOnly: true },
  { kind: 'kiro', re: /kiro cli|\bkiro\b/ },
  { kind: 'maki', re: /\bmaki\b/ },
  { kind: 'gemini', re: /\bgemini\b/ },
  { kind: 'cline', re: /\bcline\b/ },
  { kind: 'aider', re: /\baider\b/ },
  { kind: 'goose', re: /\bgoose\b/ },
  { kind: 'dsh', re: /deepseek harness|\bdsh\b/ },
];

function matchKind(text, title) {
  const body = String(text || '').toLowerCase();
  const titleText = String(title || '').toLowerCase();
  const haystack = `${titleText}\n${body}`;
  for (const rule of KIND_RULES) {
    const target = rule.titleOnly ? titleText : haystack;
    if (target && rule.re.test(target)) return rule.kind;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* state rules (evaluated against the live bottom, not scrollback)     */
/* ------------------------------------------------------------------ */

// Braille spinner frame (U+2800..U+28FF) - the standard TUI "busy" glyph set.
const SPINNER_RE = /[\u2800-\u28ff]/;

// A "busy verb" only counts at the start of a line (optionally behind box
// drawing, a bullet or a spinner glyph). This keeps sentences like
// "the build is running fine" from being read as agent activity.
const LINE_START = '(?:^|\\n)[^a-z0-9\\n]{0,12}';
const BUSY_VERBS = 'thinking|working|running|processing|generating|analyzing|analysing|searching|reading|editing|applying|compiling|installing|writing|planning|reasoning';
const ELLIPSIS = '\\s*(?:…|\\.\\.\\.)';

const WORKING_RULES = [
  { id: 'esc_interrupt', re: /esc to interrupt|esc to cancel|interrupt with esc/ },
  { id: 'ctrl_c_interrupt', re: /ctrl[+-]c to (?:interrupt|stop|cancel)/ },
  { id: 'working_verb', re: new RegExp(`${LINE_START}(?:${BUSY_VERBS})${ELLIPSIS}`) },
  { id: 'tokens', re: /\btokens?\b[^\n]{0,40}(?:·|•)/ },
  { id: 'token_counter', re: /[·•|]\s*[↓↑]?\s*[\d.,]+k?\s*tokens?\b/ },
  { id: 'braille_spinner', re: SPINNER_RE },
];

/**
 * Strict on purpose: blocked means a visible approval / question / permission
 * UI on the live screen. Anchored rules avoid matching prose that merely says
 * "allow", "approve" or "done".
 */
const BLOCKED_RULES = [
  // Claude Code permission / edit approval UI.
  { id: 'claude_proceed', re: /do you want to proceed\?/ },
  { id: 'claude_make_edit', re: /do you want to make this edit/ },
  { id: 'allow_once', re: /\ballow once\b/ },
  { id: 'allow_always', re: /\ballow always\b/ },
  { id: 'allow_tool', re: /\ballow (?:tool|command)\b[^\n?]{0,60}\?/ },
  { id: 'allow_this_time', re: /\ballow this time\b/ },
  // Codex command approval.
  { id: 'approve_command', re: /\bapprove command\?/ },
  { id: 'do_you_want_to', re: /\bdo you want to (?:run|execute|allow|approve|use this tool|continue|proceed)\b/ },
  { id: 'press_enter_confirm', re: /\bpress (?:enter|return) to (?:confirm|continue|approve|allow)\b/ },
  // Shared approval / trust / choice UI.
  { id: 'run_command', re: /\brun command\?/ },
  { id: 'trust_folder', re: /do you trust the (?:files in this )?folder|trust this folder/ },
  { id: 'yes_no_choice', re: /\[y\/n\]|\(y\/n\)|\[yes\/no\]/ },
  { id: 'numbered_yes', re: /(?:^|\n)\s*(?:❯|›|>)?\s*(?:\d+\.\s*)?1\.\s*yes\b/ },
  { id: 'approve_prompt', re: /(?:^|\n)\s*(?:❯|›|>)?\s*approve\s*(?:\?|$)/ },
  { id: 'confirm_action', re: /(?:^|\n)\s*(?:please\s+)?(?:approve|confirm|accept)\s+(?:this\s+)?(?:command|action|tool|edit)\b/ },
  { id: 'permission_required', re: /permission (?:is )?(?:required|needed)|requires approval|approval required/ },
  { id: 'waiting_input', re: /waiting for (?:your )?(?:input|approval|confirmation|response)/ },
  { id: 'select_option', re: /(?:choose|select) an option/ },
  { id: 'continue_question', re: /\bcontinue\?/ },
  { id: 'are_you_sure', re: /are you sure\?/ },
  { id: 'overwrite', re: /overwrite\s+[^\n?]{1,80}\?/ },
];

// Only unambiguous completion markers; the working -> idle transition remains
// the main "done" path (see applyTransition).
const DONE_RULES = [
  { id: 'check_done', re: new RegExp(`${LINE_START}(?:✓|✔)\\s*(?:done|complete|completed|finished)\\b`) },
  { id: 'task_complete', re: /(?:^|\n)\s*(?:all\s+)?tasks?\s+(?:complete|completed)\b/ },
];

const AGENT_PROMPT_RE = /^\s*[❯›>]\s*$/;
const AGENT_BOX_RE = /[╭╰┌└]/;

function lastNonEmpty(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = String(lines[i] || '').replace(/\s+$/, '');
    if (line.trim()) return line;
  }
  return '';
}

function isShellPrompt(line) {
  const text = String(line || '').trim();
  if (!text) return false;
  if (/^[\w.@:/~\-[\]]+\s*[$#%]$/.test(text)) return true;
  if (/^\([^)]*\)\s*[$#%]$/.test(text)) return true;
  if (/^[➜→]\s/.test(text)) return true;
  return false;
}

function firstMatch(rules, text) {
  for (const rule of rules) {
    if (rule.re.test(text)) return rule;
  }
  return null;
}

function evidenceOf(rule, bottomLines) {
  if (!rule) return null;
  return {
    ruleId: rule.id,
    lines: bottomLines.slice(-8),
  };
}

function stateResult(kind, state, rule, bottom, fallback) {
  const id = kind || 'generic';
  return {
    kind: id,
    label: AGENT_LABELS[id] || 'Agent',
    state,
    ruleId: rule ? rule.id : null,
    evidence: evidenceOf(rule, bottom),
    fallback,
  };
}

/**
 * Detect the agent kind and lifecycle state from the live bottom of a pane.
 *
 * @param {Object} input
 * @param {string[]} input.lines - bottom lines, oldest first (scrollback excluded)
 * @param {string} [input.title] - last OSC 0/2 terminal title
 * @param {string} [input.prevKind] - previously detected kind (sticky)
 * @param {number} [input.now]
 * @returns {{kind:string,label:string,state:string,ruleId:string|null,evidence:Object|null,fallback:boolean}|null}
 */
export function detectScreen({ lines = [], title = '', prevKind = '', now = Date.now() } = {}) {
  const bottom = lines
    .map((line) => String(line || '').replace(/\s+$/, ''))
    .filter((line) => line.trim())
    .slice(-40);
  if (!bottom.length) return null;

  const text = bottom.join('\n');
  const lower = text.toLowerCase();
  const lastLine = lastNonEmpty(bottom);

  const kindFromScreen = matchKind(lower, title);
  const kind = kindFromScreen || prevKind || null;

  // Shell-only screens (agent exited): clear the sticky kind unless an agent
  // box or an agent-specific hint is still visible.
  const shellOnly =
    isShellPrompt(lastLine) &&
    !AGENT_BOX_RE.test(text) &&
    !AGENT_PROMPT_RE.test(lastLine) &&
    !firstMatch(WORKING_RULES, lower);
  if (!kindFromScreen && prevKind && shellOnly) {
    return { kind: null, label: '', state: 'unknown', ruleId: null, evidence: null, fallback: true };
  }

  const blockedRule = firstMatch(BLOCKED_RULES, lower);
  const workingRule = firstMatch(WORKING_RULES, lower);
  if (!kind && !blockedRule && !workingRule) return null;

  // 1) blocked is checked first and only against the live bottom: a visible
  //    approval / question / permission UI. This mirrors Herdr's strict
  //    blocked detection.
  if (blockedRule) return stateResult(kind, 'blocked', blockedRule, bottom, false);

  // 2) working
  if (workingRule) return stateResult(kind, 'working', workingRule, bottom, false);

  // 3) explicit done marker
  const doneRule = firstMatch(DONE_RULES, lower);
  if (doneRule) return stateResult(kind, 'done', doneRule, bottom, false);

  // 4) idle: an empty agent prompt or box at the bottom, or a shell prompt
  //    for a known agent (Herdr's default_known_agent_idle_fallback).
  const hasAgentPrompt = AGENT_PROMPT_RE.test(lastLine) || AGENT_BOX_RE.test(text);
  if (kind && (hasAgentPrompt || isShellPrompt(lastLine))) {
    return stateResult(kind, 'idle', { id: 'idle_prompt' }, bottom, true);
  }
  if (!kind) return null;

  return stateResult(kind, 'idle', { id: 'default_known_agent_idle_fallback' }, bottom, true);
}

/**
 * Apply the Herdr "done" transition: an agent that was working and then
 * returns to its prompt is done until the user views the pane.
 */
export function applyTransition(prevState, next, { viewed = false } = {}) {
  if (!next) return next;
  if (next.state === 'idle' && prevState === 'working' && !viewed) {
    return { ...next, state: 'done', ruleId: 'transition_working_to_idle', fallback: false };
  }
  if (next.state === 'done' && viewed) {
    return { ...next, state: 'idle', ruleId: 'viewed', fallback: true };
  }
  return next;
}

export function labelFor(kind) {
  return AGENT_LABELS[kind] || (kind ? kind : '');
}
