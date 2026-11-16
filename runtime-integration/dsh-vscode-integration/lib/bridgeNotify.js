// ---------------------------------------------------------------------------
// Minimal DSH side of the versioned VS Code bridge (CH1): a loopback TCP
// transport that authenticates with the extension's bridge server and carries
// OUTBOUND notifications only (vscode/dshEditObserved). The agent-tool
// registration that used to share this connection was removed with the
// subtraction; the edit observer keeps this channel so confirmed tool
// evidence still reaches the extension's Changes review subsystem.
//
// Safety properties (unchanged from the transport extracted from tools.js):
//  - Missing bridge env (no port/token) => start() reports { running:false }
//    and never connects or throws.
//  - Notifications are fire-and-forget: dropped silently while disconnected
//    (never replayed on reconnect — the observer payload is advisory).
//  - Reconnect backoff re-runs the initialize handshake after each drop.
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000];
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

function bridgeEnv(env = process.env) {
  const source = env || {};
  const host = typeof source.DSH_VSCODE_BRIDGE_HOST === 'string' && source.DSH_VSCODE_BRIDGE_HOST.length > 0
    ? source.DSH_VSCODE_BRIDGE_HOST
    : '127.0.0.1';
  const rawPort = source.DSH_VSCODE_BRIDGE_PORT;
  const token = source.DSH_VSCODE_BRIDGE_TOKEN;
  const protocol = typeof source.DSH_VSCODE_BRIDGE_PROTOCOL === 'string' && source.DSH_VSCODE_BRIDGE_PROTOCOL.length > 0
    ? source.DSH_VSCODE_BRIDGE_PROTOCOL
    : '3';
  if (typeof rawPort !== 'string' || rawPort.length === 0 || typeof token !== 'string' || token.length === 0) {
    return { ok: false, reason: 'env-missing' };
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, reason: 'env-missing' };
  }
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return { ok: false, reason: 'env-invalid-host' };
  }
  return { ok: true, host, port, token, protocol };
}

/**
 * One authenticated connection generation. Speaks just enough JSON-RPC to
 * complete the initialize handshake and write id-less notification frames.
 */
export class BridgeNotifyConnection {
  constructor({ socket, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.buffer = '';
    this.disposed = false;
    this.initialized = false;
    this._initWaiters = [];
  }

  write(message) {
    if (this.disposed || this.socket.destroyed) return false;
    this.socket.write(JSON.stringify(message) + '\n');
    return true;
  }

  // Fire-and-forget JSON-RPC notification (no id). Returns false when the
  // socket is gone, uninitialized, or the write fails — callers drop the event.
  notify(method, params) {
    if (!this.initialized) return false;
    try {
      return this.write({ jsonrpc: '2.0', method, params });
    } catch {
      return false;
    }
  }

  // Send the authenticate handshake; resolves true once the server accepts.
  initialize({ token, protocolVersion, clientInfo } = {}) {
    if (this._initSent) return this._initSent;
    this._initSent = new Promise((resolve) => {
      this._resolveInit = resolve;
      const timer = setTimeout(() => resolve(false), this.timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      this._initTimer = timer;
      if (!this.write({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { token, protocolVersion, clientInfo },
      })) resolve(false);
    });
    return this._initSent;
  }

  handleData(chunk) {
    this.buffer += String(chunk);
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) this.handleLine(line);
      newline = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > MAX_FRAME_BYTES) this.dispose();
  }

  handleLine(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || message.jsonrpc !== '2.0' || message.id === undefined) return;
    if (message.id === 1 && this._resolveInit) {
      // The server replies to initialize with its advertised methods; this
      // transport registers nothing, so the list is accepted and ignored.
      const accepted = !message.error;
      this.initialized = accepted;
      clearTimeout(this._initTimer);
      const resolve = this._resolveInit;
      this._resolveInit = null;
      resolve(accepted);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.initialized = false;
    if (this._initTimer) clearTimeout(this._initTimer);
    if (this._resolveInit) { this._resolveInit(false); this._resolveInit = null; }
    try { this.socket.destroy(); } catch { /* already gone */ }
  }
}

/**
 * Connect to the extension's bridge server and keep one live generation for
 * outbound notifications, reconnecting with capped backoff after drops.
 *
 * @param {object} deps
 * @param {object} deps.env - env source (DSH_VSCODE_BRIDGE_* keys).
 * @param {object} deps.net - node:net module (or a test seam with connect()).
 * @param {string} [deps.version] - clientInfo version sent to the extension.
 * @param {number[]} [deps.backoffMs] - reconnect backoff schedule.
 * @param {Function} [deps.log] - optional logger.
 * @returns {{start: Function}} factory; start() => {running, reason?, notify, stop}
 */
export function createBridgeNotify({
  env = process.env,
  net = null,
  version = '0.12.0',
  backoffMs = DEFAULT_BACKOFF_MS,
  log = () => {},
} = {}) {
  if (!net) throw new TypeError('createBridgeNotify requires the node:net module');
  return { start() {
    const envState = bridgeEnv(env);
    if (!envState.ok) {
      return { running: false, reason: envState.reason, notify: () => false, stop() { return { stopped: true }; } };
    }

    let stopped = false;
    let disposed = false;
    let generation = null;
    let reconnectTimer = null;
    let backoffIndex = 0;

    function clearReconnect() {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function scheduleReconnect() {
      if (stopped || disposed) return;
      const delay = backoffMs[Math.min(backoffIndex, backoffMs.length - 1)];
      backoffIndex += 1;
      clearReconnect();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delay);
      if (reconnectTimer && typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
    }

    async function connect() {
      if (stopped || disposed) return;
      const socket = net.connect(envState.port, envState.host);
      const gen = new BridgeNotifyConnection({ socket });
      generation = gen;
      socket.on('data', (chunk) => gen.handleData(chunk));
      socket.on('error', (error) => {
        log(`[dsh-vscode-integration] bridge socket error: ${error && error.message ? error.message : error}`);
      });
      socket.on('close', () => {
        if (generation !== gen) return;
        gen.dispose();
        if (!stopped && !disposed) scheduleReconnect();
      });
      try {
        const accepted = await gen.initialize({
          token: envState.token,
          protocolVersion: Number(envState.protocol),
          clientInfo: { name: 'dsh-vscode-integration', version },
        });
        if (!accepted) {
          if (generation === gen) generation = null;
          gen.dispose();
          scheduleReconnect();
          return;
        }
        if (generation !== gen || gen.disposed) return;
        backoffIndex = 0;
        log('[dsh-vscode-integration] bridge notification transport connected');
      } catch (error) {
        if (generation === gen) generation = null;
        gen.dispose();
        log(`[dsh-vscode-integration] bridge initialize failed: ${error && error.message ? error.message : error}`);
        scheduleReconnect();
      }
    }

    void connect();

    return {
      running: true,
      // Outbound notification channel on the live generation (false when no
      // authenticated socket is connected — callers drop the event).
      notify(method, params) {
        if (generation) return generation.notify(method, params);
        return false;
      },
      stop() {
        if (disposed) return { stopped: true };
        disposed = true;
        stopped = true;
        clearReconnect();
        if (generation) {
          generation.dispose();
          generation = null;
        }
        return { stopped: true };
      },
    };
  } };
}
