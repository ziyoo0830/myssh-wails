/**
 * MySSH — Electron IPC bridge for the server's socket handlers.
 *
 * The desktop build has no HTTP/WebSocket port: the SSH backend runs inside the
 * Electron main process. This module adapts IPC messages to the same handler
 * functions the API layer uses:
 *
 *   /ws/pane    -> handlePaneSocket(ws)   (pane-manager.js)
 *   /ws/agents  -> attachAgentSocket(ws)  (agents.js)
 *   /ws         -> attachSshSession(ws)   (ssh.js)
 *
 * The existing handlers only need a small subset of the `ws` API, so the bridge
 * hands them `FakeWebSocket` below instead of a real socket. Importing this
 * module has no side effects.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { attachSshSession } from './ssh.js';
import { attachAgentSocket } from './agents.js';
import { handlePaneSocket } from './pane-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** URL paths served over IPC instead of a real WebSocket. */
export const BRIDGED_PATHS = new Set(['/ws', '/ws/', '/ws/pane', '/ws/agents']);

/** Absolute path of this module's directory (server/), handy for the shell. */
export const SERVER_DIR = __dirname;

/**
 * True when `rawUrl` is one of the UI's socket endpoints, regardless of scheme
 * or host: ws://myssh/ws/pane, app://myssh/ws/agents.
 */
export function isBridgedUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    return false;
  }
  return BRIDGED_PATHS.has(url.pathname);
}

/** Minimal EventEmitter matching the bits of the `ws` API the handlers use. */
class Emitter {
  constructor() {
    this._handlers = new Map();
  }

  on(event, handler) {
    if (typeof handler !== 'function') return this;
    const list = this._handlers.get(event) || [];
    list.push(handler);
    this._handlers.set(event, list);
    return this;
  }

  once(event, handler) {
    if (typeof handler !== 'function') return this;
    const wrapped = (...args) => {
      this.removeListener(event, wrapped);
      handler(...args);
    };
    return this.on(event, wrapped);
  }

  removeListener(event, handler) {
    const list = this._handlers.get(event);
    if (list) {
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    }
    return this;
  }

  off(event, handler) {
    return this.removeListener(event, handler);
  }

  removeAllListeners(event) {
    if (event === undefined) this._handlers.clear();
    else this._handlers.delete(event);
    return this;
  }

  listenerCount(event) {
    const list = this._handlers.get(event);
    return list ? list.length : 0;
  }

  emit(event, ...args) {
    const list = this._handlers.get(event);
    if (!list || !list.length) return false;
    for (const handler of [...list]) {
      try {
        handler(...args);
      } catch (err) {
        console.error(`[myssh:bridge] ${event} handler failed:`, err && err.message ? err.message : err);
      }
    }
    return true;
  }
}

/**
 * ws-compatible stand-in. `readyState = 1` makes the handlers' guards pass;
 * inbound frames are delivered as Buffers so `raw.toString()` keeps working.
 */
export class FakeWebSocket extends Emitter {
  constructor(url, { onSend, onClose } = {}) {
    super();
    this.url = String(url || 'ws://myssh/ws');
    this.readyState = 1; // OPEN
    this.bufferedAmount = 0;
    this.closeCode = 1000;
    this.closeReason = '';
    this._closed = false;
    this._onSend = typeof onSend === 'function' ? onSend : () => {};
    this._onClose = typeof onClose === 'function' ? onClose : () => {};
  }

  /** Handler -> renderer. */
  send(data) {
    if (this._closed) return;
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    try {
      this._onSend(text);
    } catch (err) {
      console.error('[myssh:bridge] send failed:', err && err.message ? err.message : err);
    }
  }

  /** Renderer -> handler. Equivalent to ws.emit('message', raw). */
  deliver(raw) {
    if (this._closed) return;
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    this.emit('message', buffer);
  }

  ping() {
    /* no transport to keep alive */
  }

  /** Renderer closed the socket, or the window is going away. */
  close(code, reason) {
    this._shutdown(code, reason);
  }

  /** Hard teardown, mirrors ws.terminate(). */
  terminate() {
    this._shutdown(1006, 'terminated');
  }

  _shutdown(code, reason) {
    if (this._closed) return;
    this._closed = true;
    this.readyState = 3; // CLOSED
    this.closeCode = typeof code === 'number' ? code : 1000;
    this.closeReason = reason === undefined ? '' : String(reason);
    try {
      this._onClose();
    } catch (err) {
      console.error('[myssh:bridge] close failed:', err && err.message ? err.message : err);
    }
    this.emit('close', this.closeCode, this.closeReason);
    if (this.listenerCount('error')) this.emit('error', new Error('socket closed'));
    this.removeAllListeners();
  }
}

/**
 * Create a fake socket and attach the handler for `url`.
 *
 * @param {string} url        the URL the renderer asked for
 * @param {(text: string) => void} onSend  delivers handler output to the renderer
 * @param {() => void} onClose             tells the renderer the socket closed
 * @returns {FakeWebSocket}
 */
export function openBridgedSocket(url, { onSend, onClose } = {}) {
  const socket = new FakeWebSocket(url, { onSend, onClose });

  let pathname = '/ws';
  try {
    pathname = new URL(socket.url).pathname;
  } catch {
    /* keep the default endpoint */
  }

  if (pathname === '/ws/agents') attachAgentSocket(socket);
  else if (pathname === '/ws/pane') handlePaneSocket(socket);
  else attachSshSession(socket);

  return socket;
}

export default { BRIDGED_PATHS, isBridgedUrl, FakeWebSocket, openBridgedSocket, SERVER_DIR };
