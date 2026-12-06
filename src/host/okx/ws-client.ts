import type { OkxEnvironment, WsChannelStatus } from '../../shared/types.js';
import {
  buildOkxWsLoginMessage,
  getOkxEndpoints,
  type OkxCredentialManager,
} from './auth.js';
import type { OkxRestSynchronizer } from './rest-sync.js';
import type { OkxStateMirror } from './state-mirror.js';

// ============================================================================
// OKX v5 Three-Channel Read-Only WebSocket Manager
// Channels:
//   1. Public   -> tickers, mark-price (dynamic instrument subscriptions)
//   2. Private  -> account, positions, orders (authenticated with read-only key)
//   3. Business -> orders-algo (TP/SL, OCO, trigger, trailing-stop events)
// ============================================================================

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

const WS_OPEN = 1;
const PING_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 10_000;
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

interface ManagedSocket {
  readonly channel: 'public' | 'private' | 'business';
  socket: WebSocketLike | null;
  authenticated: boolean;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  pongTimer: ReturnType<typeof setTimeout> | null;
  lastPingSentAtMs: number | null;
  status: WsChannelStatus;
}

export interface OkxWsManagerOptions {
  readonly wsFactory?: WebSocketFactory;
  readonly nowFn?: () => number;
  readonly onStatusChange?: (status: WsChannelStatus) => void;
}

export class OkxWsManager {
  private readonly wsFactory: WebSocketFactory;
  private readonly nowFn: () => number;
  private readonly onStatusChange?: (status: WsChannelStatus) => void;

  private running = false;
  private environment: OkxEnvironment = 'live';
  private subscribedInstruments = new Set<string>();
  private sockets = new Map<'public' | 'private' | 'business', ManagedSocket>();

  constructor(
    private readonly credentials: OkxCredentialManager,
    private readonly mirror: OkxStateMirror,
    private readonly restSync: OkxRestSynchronizer,
    options: OkxWsManagerOptions = {},
  ) {
    this.wsFactory =
      options.wsFactory ??
      ((url) => new globalThis.WebSocket(url) as unknown as WebSocketLike);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onStatusChange = options.onStatusChange;

    for (const channel of ['public', 'private', 'business'] as const) {
      this.sockets.set(channel, {
        channel,
        socket: null,
        authenticated: false,
        reconnectAttempt: 0,
        reconnectTimer: null,
        pingTimer: null,
        pongTimer: null,
        lastPingSentAtMs: null,
        status: {
          channel,
          state: 'disconnected',
          latencyMs: null,
          lastMessageAtMs: null,
          lastError: null,
        },
      });
    }
  }

  async start(env: OkxEnvironment, instruments: readonly string[]): Promise<void> {
    this.environment = env;
    this.mirror.setEnvironment(env);
    this.subscribedInstruments = new Set(instruments.filter((s) => s.trim().length > 0));
    this.running = true;

    const creds = await this.credentials.resolve();
    this.mirror.setCredentialsConfigured(creds !== null);

    // Cold-start REST hydration before/alongside WS streams
    if (creds) {
      void this.restSync.syncAll(env);
    }

    this.connectChannel('public');
    if (creds) {
      this.connectChannel('private');
      this.connectChannel('business');
    } else {
      this.setChannelStatus('private', { state: 'disconnected', lastError: 'Read-only credentials not configured' });
      this.setChannelStatus('business', { state: 'disconnected', lastError: 'Read-only credentials not configured' });
    }
  }

  async restart(env: OkxEnvironment, instruments: readonly string[]): Promise<void> {
    this.stop();
    await this.start(env, instruments);
  }

  stop(): void {
    this.running = false;
    for (const managed of this.sockets.values()) {
      this.teardownSocket(managed);
      this.setChannelStatus(managed.channel, {
        state: 'disconnected',
        latencyMs: null,
      });
    }
  }

  /**
   * Dynamically synchronize public ticker/mark-price subscriptions when
   * watches, positions, or configured instruments change.
   */
  updateInstruments(instruments: readonly string[]): void {
    const next = new Set(instruments.filter((s) => s.trim().length > 0));
    const added: string[] = [];
    const removed: string[] = [];

    for (const id of next) {
      if (!this.subscribedInstruments.has(id)) added.push(id);
    }
    for (const id of this.subscribedInstruments) {
      if (!next.has(id)) removed.push(id);
    }
    this.subscribedInstruments = next;

    const pub = this.sockets.get('public');
    if (!pub || !pub.socket || pub.socket.readyState !== WS_OPEN) return;

    if (added.length > 0) {
      this.sendPublicSub(pub.socket, 'subscribe', added);
    }
    if (removed.length > 0) {
      this.sendPublicSub(pub.socket, 'unsubscribe', removed);
    }
  }

  private connectChannel(channel: 'public' | 'private' | 'business'): void {
    const managed = this.sockets.get(channel);
    if (!managed || !this.running) return;
    this.teardownSocket(managed);

    const endpoints = getOkxEndpoints(this.environment);
    const url =
      channel === 'public'
        ? endpoints.publicWsUrl
        : channel === 'private'
          ? endpoints.privateWsUrl
          : endpoints.businessWsUrl;

    this.setChannelStatus(channel, {
      state: managed.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
      lastError: null,
    });

    let ws: WebSocketLike;
    try {
      ws = this.wsFactory(url);
    } catch (err) {
      this.setChannelStatus(channel, {
        state: 'error',
        lastError: err instanceof Error ? err.message : String(err),
      });
      this.scheduleReconnect(managed);
      return;
    }

    managed.socket = ws;
    managed.authenticated = channel === 'public';

    ws.onopen = () => {
      if (managed.socket !== ws || !this.running) return;
      managed.reconnectAttempt = 0;
      this.startHeartbeat(managed);

      if (channel === 'public') {
        this.setChannelStatus('public', { state: 'connected', lastError: null });
        const list = Array.from(this.subscribedInstruments);
        if (list.length > 0) {
          this.sendPublicSub(ws, 'subscribe', list);
        }
      } else {
        void this.authenticatePrivateSocket(managed, ws);
      }
    };

    ws.onmessage = (ev) => {
      if (managed.socket !== ws) return;
      this.handleMessage(managed, ev.data);
    };

    ws.onerror = () => {
      if (managed.socket !== ws) return;
      this.setChannelStatus(channel, {
        state: 'error',
        lastError: `WebSocket ${channel} transport error`,
      });
    };

    ws.onclose = () => {
      if (managed.socket !== ws) return;
      this.clearTimers(managed);
      managed.socket = null;
      managed.authenticated = false;
      if (this.running) {
        this.setChannelStatus(channel, { state: 'reconnecting' });
        this.scheduleReconnect(managed);
      } else {
        this.setChannelStatus(channel, { state: 'disconnected' });
      }
    };
  }

  private async authenticatePrivateSocket(managed: ManagedSocket, ws: WebSocketLike): Promise<void> {
    const creds = await this.credentials.resolve();
    if (!creds || managed.socket !== ws || ws.readyState !== WS_OPEN) {
      this.setChannelStatus(managed.channel, {
        state: 'disconnected',
        lastError: 'Read-only credentials missing during WS login',
      });
      return;
    }
    const loginMsg = buildOkxWsLoginMessage(creds, this.nowFn());
    ws.send(JSON.stringify(loginMsg));
  }

  private handleMessage(managed: ManagedSocket, rawData: unknown): void {
    const nowMs = this.nowFn();
    const text = typeof rawData === 'string' ? rawData : String(rawData ?? '');

    if (text === 'pong') {
      if (managed.pongTimer) {
        clearTimeout(managed.pongTimer);
        managed.pongTimer = null;
      }
      const latency = managed.lastPingSentAtMs !== null ? Math.max(0, nowMs - managed.lastPingSentAtMs) : null;
      this.setChannelStatus(managed.channel, {
        latencyMs: latency,
        lastMessageAtMs: nowMs,
      });
      return;
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    this.setChannelStatus(managed.channel, { lastMessageAtMs: nowMs });

    // Login response
    if (msg.event === 'login') {
      if (msg.code === '0') {
        managed.authenticated = true;
        this.setChannelStatus(managed.channel, { state: 'connected', lastError: null });
        this.subscribeAuthenticatedChannel(managed);
        // Reconcile state via REST after authenticated reconnect
        void this.restSync.syncAll(this.environment);
      } else {
        this.setChannelStatus(managed.channel, {
          state: 'error',
          lastError: `WS login failed (${String(msg.code)}): ${String(msg.msg ?? '')}`,
        });
      }
      return;
    }

    if (msg.event === 'error') {
      this.setChannelStatus(managed.channel, {
        lastError: `WS error (${String(msg.code)}): ${String(msg.msg ?? '')}`,
      });
      return;
    }

    if (msg.event === 'subscribe' || msg.event === 'unsubscribe') {
      return;
    }

    // Data push frames
    const arg = msg.arg as Record<string, unknown> | undefined;
    const data = Array.isArray(msg.data) ? (msg.data as Record<string, unknown>[]) : [];
    const ch = typeof arg?.channel === 'string' ? arg.channel : '';
    if (!ch || data.length === 0) return;

    if (ch === 'tickers') {
      for (const item of data) this.mirror.upsertTicker(item, nowMs);
    } else if (ch === 'mark-price') {
      for (const item of data) this.mirror.upsertMarkPrice(item, nowMs);
    } else if (ch === 'account') {
      for (const item of data) this.mirror.upsertAccount(item, nowMs);
    } else if (ch === 'positions') {
      for (const item of data) this.mirror.upsertPosition(item, nowMs);
    } else if (ch === 'orders') {
      for (const item of data) this.mirror.upsertOrder(item, nowMs);
    } else if (ch === 'orders-algo' || ch === 'algo-advance') {
      for (const item of data) this.mirror.upsertAlgoOrder(item, nowMs);
    }
  }

  private subscribeAuthenticatedChannel(managed: ManagedSocket): void {
    const ws = managed.socket;
    if (!ws || ws.readyState !== WS_OPEN) return;

    if (managed.channel === 'private') {
      ws.send(
        JSON.stringify({
          op: 'subscribe',
          args: [
            { channel: 'account' },
            { channel: 'positions', instType: 'ANY' },
            { channel: 'orders', instType: 'ANY' },
          ],
        }),
      );
    } else if (managed.channel === 'business') {
      ws.send(
        JSON.stringify({
          op: 'subscribe',
          args: [
            { channel: 'orders-algo', instType: 'ANY' },
            { channel: 'algo-advance', instType: 'ANY' },
          ],
        }),
      );
    }
  }

  private sendPublicSub(ws: WebSocketLike, op: 'subscribe' | 'unsubscribe', instIds: readonly string[]): void {
    const args: Array<{ channel: string; instId: string }> = [];
    for (const instId of instIds) {
      args.push({ channel: 'tickers', instId });
      // OKX mark-price channel applies to derivatives/margin; subscribing is harmless and auto-ignored if unsupported
      if (instId.includes('-SWAP') || instId.split('-').length >= 3) {
        args.push({ channel: 'mark-price', instId });
      }
    }
    if (args.length > 0 && ws.readyState === WS_OPEN) {
      ws.send(JSON.stringify({ op, args }));
    }
  }

  private startHeartbeat(managed: ManagedSocket): void {
    this.clearTimers(managed);
    managed.pingTimer = setInterval(() => {
      const ws = managed.socket;
      if (!ws || ws.readyState !== WS_OPEN) return;
      managed.lastPingSentAtMs = this.nowFn();
      ws.send('ping');
      managed.pongTimer = setTimeout(() => {
        if (managed.socket === ws) {
          ws.close(4000, 'pong timeout');
        }
      }, PONG_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
  }

  private scheduleReconnect(managed: ManagedSocket): void {
    if (!this.running) return;
    if (managed.reconnectTimer) {
      clearTimeout(managed.reconnectTimer);
    }
    const delay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** managed.reconnectAttempt);
    managed.reconnectAttempt += 1;
    managed.reconnectTimer = setTimeout(() => {
      managed.reconnectTimer = null;
      this.connectChannel(managed.channel);
    }, delay);
  }

  private clearTimers(managed: ManagedSocket): void {
    if (managed.pingTimer) {
      clearInterval(managed.pingTimer);
      managed.pingTimer = null;
    }
    if (managed.pongTimer) {
      clearTimeout(managed.pongTimer);
      managed.pongTimer = null;
    }
    if (managed.reconnectTimer) {
      clearTimeout(managed.reconnectTimer);
      managed.reconnectTimer = null;
    }
  }

  private teardownSocket(managed: ManagedSocket): void {
    this.clearTimers(managed);
    const ws = managed.socket;
    managed.socket = null;
    managed.authenticated = false;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close(1000, 'shutdown');
      } catch {
        // Ignore close errors
      }
    }
  }

  private setChannelStatus(
    channel: 'public' | 'private' | 'business',
    patch: Partial<Omit<WsChannelStatus, 'channel'>>,
  ): void {
    const managed = this.sockets.get(channel);
    if (!managed) return;
    const prevState = managed.status.state;
    managed.status = {
      ...managed.status,
      ...patch,
      channel,
    };
    this.mirror.updateChannelStatus(managed.status);
    if (prevState !== managed.status.state && this.onStatusChange) {
      this.onStatusChange(managed.status);
    }
  }
}
