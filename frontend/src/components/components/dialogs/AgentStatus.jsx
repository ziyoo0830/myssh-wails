import React, { useCallback, useEffect, useRef, useState } from 'react';
import { activatePane, activateTab, closeDialog, getLiveAgents, getState, subscribe } from '../../store.js';
import DialogShell from './DialogShell.jsx';
import Icon from '../Icon.jsx';
import { STATE_ICON, STATE_LABEL } from '../../lib/agent-state.js';

/**
 * Agent 状态表（Ctrl+K）。
 *
 * 只做一件事：把所有窗格里跑着的 agent 的当前状态列出来。
 * 不做操作、不做分组、不做历史 —— 要看细节就点「定位」跳回那个窗格。
 *
 * 数据来源：
 *   - 状态：窗格终端收到的 OSC 7501（hermes 自己上报的）
 *   - profile 名：用户敲的命令（因为 OSC 里只有 app=hermes，没有 profile）
 */
export default function AgentStatusDialog({ dialog }) {
  /*
   * 注意：这里刻意不调 useApp()。
   *
   * useApp() 订阅整个 store，OSC 状态一上报就整面板重渲染一次。
   * 面板只需要 agent 列表，已经通过下面的 subscribe + load() 自己拿了，
   * 订阅全局反而会造成无谓的重渲染（也就是看到的闪动）。
   */
  const close = () => closeDialog(dialog.id, true);
  const [rows, setRows] = useState([]);
  const [remote, setRemote] = useState([]);
  const [remoteErr, setRemoteErr] = useState('');
  const [remoteHost, setRemoteHost] = useState('');

  /*
   * 防抖用的签名：内容没变就不 setState。
   *
   * 面板会跟着 store 的每次 emit 重读（OSC 上报很频繁），
   * 如果每次都无条件 setRows，整张表会不停重渲染 —— 看起来就是闪动。
   * 拿一个字符串签名比一比，真变了才更新。
   */
  const rowsSigRef = useRef('');
  const remoteSigRef = useRef('');
  /*
   * remote / remoteHost 用 ref 镜像一份。
   * 这样 load 的依赖数组是空的，引用永远稳定 —— 否则 remote 一变，
   * load 重建 → 下面的 effect 重跑 → 退订再订阅，白白折腾。
   */
  const remoteRef = useRef([]);
  const remoteHostRef = useRef('');

  /*
   * 两个数据源合并：
   *   1. 窗格里的 OSC 7501 —— 精确状态（工作中/完成/等待/异常/空闲）
   *   2. 远程扫描 —— 发现别的 SSH 客户端跑的 agent（只知道在不在跑）
   *
   * 同一个 profile 如果两边都有，用窗格的（更准）。
   */
  const load = useCallback(() => {
    const live = getLiveAgents();
    const local = live.map((a) => ({
      key: a.paneId,
      paneId: a.paneId,
      profile: a.profile || a.label || 'hermes',
      state: a.state || 'idle',
      stateLabel: STATE_LABEL[a.state] || a.stateLabel || '空闲',
      host: a.host || '',
      username: a.username || '',
      external: false,
    }));

    const localNames = new Set(local.map((r) => r.profile));
    const merged = [...local];
    for (const r of remoteRef.current) {
      // 窗格里已经在看这个 profile 了，就不重复列
      if (localNames.has(r.name)) continue;
      merged.push({
        key: `remote:${r.name}`,
        paneId: '',
        profile: r.name,
        // 外部 agent 只知道在不在跑，判断不了忙碌/空闲
        state: r.running ? 'external' : 'offline',
        // 用半角括号：全角（）在这一列里空隙太大
        stateLabel: r.running ? '运行中 (外部)' : '未启动',
        host: remoteHostRef.current || '',
        username: '',
        external: true,
      });
    }
    /*
     * 只有内容真的变了才 setState。
     * 签名取"每行的关键字段"，顺序无关紧要（load 内部顺序稳定）。
     */
    const sig = merged.map((r) => `${r.key}|${r.profile}|${r.state}|${r.stateLabel}`).join(';');
    if (sig !== rowsSigRef.current) {
      rowsSigRef.current = sig;
      setRows(merged);
    }
  }, []);

  /* 远程扫描：只扫当前窗格所在的主机，每 8 秒一次 */
  useEffect(() => {
    const host = (() => {
      const s = getState();
      const tab = s.tabs.find((t) => t.id === s.activeTabId);
      const p = tab && tab.panes.find((x) => x.id === tab.activePaneId);
      return (p && p.session && p.session.host) || '';
    })();
    setRemoteHost(host);
    remoteHostRef.current = host;
    if (!host) return undefined;

    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch(`/api/agents/live?host=${encodeURIComponent(host)}`);
        const json = await res.json();
        if (!alive) return;
        if (!res.ok) {
          setRemoteErr(json.error || '读取失败');
          return;
        }
        setRemoteErr('');
        /*
         * 每 8 秒轮询一次，但内容通常不变。
         * 无条件 setRemote 会让整张表每 8 秒重渲染一次 —— 闪动就是这么来的。
         */
        const next = json.agents || [];
        const sig = next.map((a) => `${a.name}|${a.running}|${a.pid || ''}`).join(';');
        if (sig !== remoteSigRef.current) {
          remoteSigRef.current = sig;
          remoteRef.current = next;
          setRemote(next);
          // 远程数据变了要重算表格（load 的依赖是空的，不会自动触发）
          load();
        }
      } catch (err) {
        if (alive) setRemoteErr(err.message || '读取失败');
      }
    };
    tick();
    const timer = setInterval(tick, 8000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    load();
    // OSC 上报会触发 store 的 emit，这里跟着重读，不用轮询
    return subscribe(() => load());
  }, [load]);

  /** 跳到这个 agent 所在的窗格 */
  const locate = (row) => {
    const s = getState();
    const tab = s.tabs.find((t) => t.panes.some((p) => p.id === row.paneId));
    if (!tab) return;
    activateTab(tab.id);
    activatePane(tab.id, row.paneId);
    close();
  };

  /* 表格按状态排序：异常的排最前，其次等你、干活、完成、空闲、外部运行、未启动 */
  const ORDER = { errored: 0, blocked: 1, working: 2, done: 3, idle: 4, external: 5, offline: 6 };
  const sorted = [...rows].sort((a, b) => (ORDER[a.state] ?? 9) - (ORDER[b.state] ?? 9));

  return (
    <DialogShell
      title="Agent 状态"
      // 宽一点：底部说明是一整句中文，640 放不下会折行
      width={780}
      onClose={close}
      closeReason={true}
      onBackdrop={close}
      footer={
        <>
          <span className="agent-table-summary">
            {sorted.length ? `${sorted.length} 个 agent` : ''}
          </span>
          <button type="button" className="btn primary" onClick={close}>
            关闭
          </button>
        </>
      }
    >
      {!sorted.length ? (
        <div className="agent-table-empty">
          还没有 agent 在跑。在终端里输入 <code>agent2</code> 或 <code>hermes</code> 启动一个。
        </div>
      ) : (
        <>
          <table className="agent-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>状态</th>
              <th>主机</th>
              <th aria-label="操作" />
            </tr>
          </thead>
          <tbody>
            {sorted.map((row) => (
              <tr key={row.key} className={row.state}>
                <td className="agent-table-name">{row.profile}</td>
                <td>
                  <span className={`agent-state ${row.state}`}>
                    {/* external 不是标准状态，单独给个图标 */}
                    <Icon name={row.state === 'external' ? 'server' : STATE_ICON[row.state] || 'info'} />
                    {row.stateLabel}
                  </span>
                </td>
                <td className="agent-table-host">
                  {row.username ? `${row.username}@` : ''}
                  {row.host}
                </td>
                <td className="agent-table-action">
                  {/* 外部 agent 不在本程序窗格里，没法定位 */}
                  {row.external ? null : (
                    <button type="button" className="btn" onClick={() => locate(row)} title="跳到这个 agent 所在的窗格">
                      定位
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          </table>
          {sorted.some((r) => r.external) ? (
            <div className="agent-table-note">
              <code>运行中 (外部)</code> 是别的 SSH 客户端跑的 agent，只能看出在不在跑；忙碌/完成这些状态要靠 MySSH 窗格里的上报。
            </div>
          ) : null}
          {remoteErr ? <div className="agent-table-note error">远程扫描失败：{remoteErr}</div> : null}
        </>
      )}
    </DialogShell>
  );
}
