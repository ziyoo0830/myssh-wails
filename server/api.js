/**
 * MySSH API（唯一入口）。
 *
 * 桌面版没有 HTTP 服务：Electron 主进程把 `app://myssh/api/...` 的请求
 * 转成 Node 风格的 req/res，交给这里的 `handleApi`（见 desktop-electron/protocol.js）。
 * 所以这个文件只做路由和业务调用，不监听端口、不提供静态文件。
 */
import { answerAgent, launchAgent, scanAgents, scanHosts, sendToAgent, stopAgent } from './agent-providers.js';
import { listAgents } from './agent-list.js';
import { probeHermes } from './hermes.js';
import {
  closePane,
  createPane,
  getPane,
  listPanes,
  paneInput,
  paneKeys,
  paneRead,
  paneSetAgent,
  waitAgentState,
} from './pane-manager.js';
import { deleteKnownHost, loadKnownHosts, loadSessions, saveSessions } from './store.js';

/** /api/agents/<name> 的动作表 */
const AGENT_ACTIONS = {
  stop: (target, payload) => stopAgent(target, payload.session),
  send: (target, payload) =>
    sendToAgent(target, payload.session, payload.text, {
      steer: payload.steer,
      // 'answer' = 回答 agent 的提问（不立刻算作派了新任务）；'task' = 派新任务
      mode: payload.mode,
    }),
  answer: (target, payload) =>
    answerAgent(target, payload.session, { index: payload.index, current: payload.current }),
  launch: (target, payload) =>
    launchAgent(target, {
      agent: payload.agent,
      cwd: payload.cwd,
      permissionMode: payload.permissionMode,
      worktree: payload.worktree,
      extraArgs: payload.extraArgs,
    }),
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 路由一次 API 调用。req/res 是 Node 风格的适配对象，
 * 桌面壳（protocol.js）和测试都能直接复用。
 */
export async function handleApi(req, res, pathname, url) {
  if (pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, name: 'myssh', time: new Date().toISOString() });
  }

  if (pathname === '/api/sessions') {
    if (req.method === 'GET') return sendJson(res, 200, loadSessions());
    if (req.method === 'PUT' || req.method === 'POST') {
      try {
        const body = await readBody(req);
        const data = JSON.parse(body || '{}');
        const saved = saveSessions(data);
        return sendJson(res, 200, saved);
      } catch (err) {
        return sendJson(res, 400, { error: err.message || '保存会话失败' });
      }
    }
    return sendJson(res, 405, { error: 'method not allowed' });
  }

  if (pathname === '/api/known-hosts') {
    if (req.method === 'GET') return sendJson(res, 200, loadKnownHosts());
    return sendJson(res, 405, { error: 'method not allowed' });
  }

  // Hermes 多 agent 工作区：按主机名探测远端的 agent / tmux 会话 / 进程
  if (pathname === '/api/hermes') {
    const host = url.searchParams.get('host') || '';
    const data = loadSessions();
    const target = (data.sessions || []).find((s) => s.host === host || s.id === host);
    if (!target) return sendJson(res, 404, { error: '找不到这个主机的会话' });
    try {
      const result = await probeHermes(target);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 502, { error: (err && err.message) || '探测失败' });
    }
  }

  /*
   * Agent 操作：停止 / 追加指令 / 确认框选择 / 启动。
   * 统一走 POST + JSON body，错误统一返回 { error }。
   */
  if (pathname.startsWith('/api/agents/') && AGENT_ACTIONS[pathname.slice('/api/agents/'.length)]) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    let payload = {};
    try {
      payload = JSON.parse((await readBody(req)) || '{}');
    } catch {
      return sendJson(res, 400, { error: '请求格式不正确' });
    }
    const data = loadSessions();
    const target = (data.sessions || []).find((s) => s.host === payload.host || s.id === payload.host);
    if (!target) return sendJson(res, 404, { error: '找不到这个主机的会话' });
    try {
      const result = await AGENT_ACTIONS[pathname.slice('/api/agents/'.length)](target, payload);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 502, { error: (err && err.message) || '操作失败' });
    }
  }

  // 多主机总览：一次扫描所有（或 ids 指定的）已保存主机
  if (pathname === '/api/agents/fleet') {
    const ids = (url.searchParams.get('ids') || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const data = loadSessions();
    const all = data.sessions || [];
    const targets = ids.length ? all.filter((session) => ids.includes(session.id)) : all;
    if (!targets.length) return sendJson(res, 200, { scannedAt: Date.now(), hosts: [] });
    try {
      const hosts = await scanHosts(targets, { concurrency: 4 });
      return sendJson(res, 200, { scannedAt: Date.now(), hosts });
    } catch (err) {
      return sendJson(res, 502, { error: (err && err.message) || '探测失败' });
    }
  }

  // Agent 状态扫描：Hermes + 其它终端 CLI agent（提供方见 server/agent-providers.js）
  if (pathname === '/api/agents/scan') {
    const host = url.searchParams.get('host') || '';
    const data = loadSessions();
    const target = (data.sessions || []).find((s) => s.host === host || s.id === host);
    if (!target) return sendJson(res, 404, { error: '找不到这个主机的会话' });
    try {
      const result = await scanAgents(target);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 502, { error: (err && err.message) || '探测失败' });
    }
  }

  if (pathname.startsWith('/api/known-hosts/')) {
    const id = decodeURIComponent(pathname.slice('/api/known-hosts/'.length));
    if (req.method === 'DELETE') {
      const removed = deleteKnownHost(id);
      return sendJson(res, removed ? 200 : 404, { ok: removed, id });
    }
    return sendJson(res, 405, { error: 'method not allowed' });
  }

  if (pathname === '/api/panes') {
    if (req.method === 'GET') return sendJson(res, 200, { panes: listPanes() });
    if (req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const pane = createPane(body, { cols: body.cols, rows: body.rows });
        return sendJson(res, 200, { pane: pane.id, status: pane.status });
      } catch (err) {
        if (err && err.code === 'pane_limit') {
          return sendJson(res, 429, { error: err.message, code: err.code, maxPanes: err.maxPanes });
        }
        return sendJson(res, 400, { error: err.message || '创建窗格失败' });
      }
    }
    return sendJson(res, 405, { error: 'method not allowed' });
  }

  const paneMatch = pathname.match(/^\/api\/panes\/([^/]+)(?:\/(read|input|keys|close))?$/);
  if (paneMatch) {
    const paneId = decodeURIComponent(paneMatch[1]);
    const action = paneMatch[2];
    const pane = getPane(paneId);
    if (!pane) return sendJson(res, 404, { error: '窗格不存在' });
    try {
      if (action === 'read' && req.method === 'GET') {
        const lines = Number(url.searchParams.get('lines') || 80);
        return sendJson(res, 200, { paneId, text: paneRead(paneId, lines) });
      }
      if (action === 'input' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        paneInput(paneId, body.data || '');
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'keys' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        paneKeys(paneId, body.keys || []);
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'close' && req.method === 'POST') {
        closePane(paneId);
        return sendJson(res, 200, { ok: true });
      }
      if (!action && req.method === 'GET') {
        return sendJson(res, 200, { pane });
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '操作失败' });
    }
  }

  /*
   * 远程 agent 清单：给 Ctrl+K 表格兜底。
   *
   * 窗格里的 agent 靠 OSC 7501 上报状态（精确）；
   * 但如果你用别的 SSH 客户端跑 agent，MySSH 收不到上报，
   * 这时靠这个接口读 hermes 写在磁盘上的运行时状态，至少能显示「运行中」。
   */
  if (pathname === '/api/agents/live') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    const host = url.searchParams.get('host') || '';
    const data = loadSessions();
    const target = (data.sessions || []).find((s) => s.host === host || s.id === host);
    if (!target) return sendJson(res, 404, { error: '找不到这个主机的会话' });
    try {
      const agents = await listAgents(target);
      return sendJson(res, 200, { agents, host: target.host });
    } catch (err) {
      return sendJson(res, 502, { error: (err && err.message) || '读取失败' });
    }
  }

  if (pathname === '/api/agents') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    const agents = listPanes()
      .filter((p) => p.agent)
      .map((p) => ({
        paneId: p.paneId,
        title: p.title,
        host: p.host,
        kind: p.agent.kind,
        label: p.agent.label,
        state: p.agent.state,
        source: p.agent.source,
        message: p.agent.message,
        since: p.agent.since,
        agent: p.agent,
      }));
    return sendJson(res, 200, { agents });
  }

  const agentReport = pathname.match(/^\/api\/agents\/([^/]+)\/report$/);
  if (agentReport) {
    const paneId = decodeURIComponent(agentReport[1]);
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    if (!getPane(paneId)) return sendJson(res, 404, { error: '窗格不存在' });
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      paneSetAgent(paneId, body);
      const pane = getPane(paneId);
      return sendJson(res, 200, { ok: true, agent: pane ? pane.agent : null });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '上报失败' });
    }
  }

  const agentExplain = pathname.match(/^\/api\/agents\/([^/]+)\/explain$/);
  if (agentExplain) {
    const paneId = decodeURIComponent(agentExplain[1]);
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
    const pane = getPane(paneId);
    if (!pane) return sendJson(res, 404, { error: '窗格不存在' });
    const agent = pane.agent;
    return sendJson(res, 200, {
      paneId,
      title: pane.title,
      agent,
      detection: agent
        ? {
            source: agent.source,
            ruleId: agent.evidence && agent.evidence.ruleId ? agent.evidence.ruleId : null,
            lines: (agent.evidence && agent.evidence.lines) || [],
          }
        : null,
    });
  }

  const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)\/(status|prompt|keys|wait)$/);
  if (agentMatch) {
    const paneId = decodeURIComponent(agentMatch[1]);
    const action = agentMatch[2];
    const pane = getPane(paneId);
    if (!pane) return sendJson(res, 404, { error: '窗格不存在' });
    try {
      if (action === 'status' && req.method === 'GET') {
        return sendJson(res, 200, { paneId, agent: pane.agent });
      }
      if (action === 'prompt' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        paneInput(paneId, String(body.text || ''));
        if (body.enter !== false) {
          setTimeout(() => {
            try {
              paneInput(paneId, '\r');
            } catch {
              /* ignore */
            }
          }, 30);
        }
        if (body.wait) {
          const agent = await waitAgentState(paneId, ['idle', 'done', 'blocked'], body.timeout || 60000);
          return sendJson(res, 200, { ok: true, agent });
        }
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'keys' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        paneKeys(paneId, body.keys || []);
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'wait' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const until = body.until ? (Array.isArray(body.until) ? body.until : [body.until]) : ['idle', 'done', 'blocked'];
        const agent = await waitAgentState(paneId, until, body.timeout || 60000);
        return sendJson(res, 200, { ok: true, agent });
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '操作失败' });
    }
  }

  return sendJson(res, 404, { error: 'unknown api endpoint' });
}
