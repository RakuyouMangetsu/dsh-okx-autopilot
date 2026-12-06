import type { CredentialsTestResponse } from '../../shared/protocol.js';
import type { OkxEnvironment } from '../../shared/types.js';
import {
  getOkxEndpoints,
  signOkxRestGet,
  type OkxCredentialManager,
  type OkxReadOnlyCredentials,
} from './auth.js';
import type { OkxStateMirror } from './state-mirror.js';

// ============================================================================
// OKX v5 Read-Only REST Synchronizer
// Strictly GET requests only. Used for cold-start hydration, WS reconnect
// reconciliation, and Settings "Test Connection" probe.
// ============================================================================

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface OkxRestEnvelope {
  readonly code: string;
  readonly msg: string;
  readonly data?: Record<string, unknown>[];
}

const READONLY_PATHS = {
  balance: '/api/v5/account/balance',
  positions: '/api/v5/account/positions',
  ordersPending: '/api/v5/trade/orders-pending',
  ordersHistory: '/api/v5/trade/orders-history?limit=50',
  algoConditional: '/api/v5/trade/orders-algo-pending?ordType=conditional',
  algoOco: '/api/v5/trade/orders-algo-pending?ordType=oco',
  algoTrigger: '/api/v5/trade/orders-algo-pending?ordType=trigger',
  algoMoveStop: '/api/v5/trade/orders-algo-pending?ordType=move_order_stop',
  algoHistoryConditional: '/api/v5/trade/orders-algo-history?state=effective&ordType=conditional&limit=20',
  algoHistoryOco: '/api/v5/trade/orders-algo-history?state=effective&ordType=oco&limit=20',
  algoHistoryTrigger: '/api/v5/trade/orders-algo-history?state=effective&ordType=trigger&limit=20',
} as const;

export interface RestSyncResult {
  readonly ok: boolean;
  readonly syncedAtMs: number;
  readonly error?: string;
}

export class OkxRestSynchronizer {
  private readonly fetchImpl: FetchLike;
  private readonly nowFn: () => number;

  constructor(
    private readonly credentials: OkxCredentialManager,
    private readonly mirror: OkxStateMirror,
    options: { readonly fetchImpl?: FetchLike; readonly nowFn?: () => number } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private async signedGet(
    creds: OkxReadOnlyCredentials,
    env: OkxEnvironment,
    path: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const endpoints = getOkxEndpoints(env);
    const headers = signOkxRestGet(creds, path, env, new Date(this.nowFn()));
    const res = await this.fetchImpl(`${endpoints.restBaseUrl}${path}`, {
      method: 'GET',
      headers,
      signal,
    });
    if (!res.ok) {
      throw new Error(`OKX GET ${path} HTTP ${res.status}`);
    }
    const json = (await res.json()) as OkxRestEnvelope;
    if (json.code !== '0') {
      throw new Error(`OKX GET ${path} error ${json.code}: ${json.msg}`);
    }
    return Array.isArray(json.data) ? json.data : [];
  }

  /**
   * Cold-start or post-reconnect full state reconciliation.
   * Reconciles vanished open orders / algo orders against recent history so
   * fills/triggers that occurred while disconnected are never missed.
   */
  async syncAll(env: OkxEnvironment, signal?: AbortSignal): Promise<RestSyncResult> {
    const nowMs = this.nowFn();
    const creds = await this.credentials.resolve();
    this.mirror.setCredentialsConfigured(creds !== null);
    if (!creds) {
      return { ok: false, syncedAtMs: nowMs, error: 'Read-only OKX credentials not configured.' };
    }

    try {
      const [balances, positions, openOrders, algoCond, algoOco, algoTrig, algoMove] = await Promise.all([
        this.signedGet(creds, env, READONLY_PATHS.balance, signal),
        this.signedGet(creds, env, READONLY_PATHS.positions, signal),
        this.signedGet(creds, env, READONLY_PATHS.ordersPending, signal),
        this.signedGet(creds, env, READONLY_PATHS.algoConditional, signal).catch(() => []),
        this.signedGet(creds, env, READONLY_PATHS.algoOco, signal).catch(() => []),
        this.signedGet(creds, env, READONLY_PATHS.algoTrigger, signal).catch(() => []),
        this.signedGet(creds, env, READONLY_PATHS.algoMoveStop, signal).catch(() => []),
      ]);

      if (balances[0]) {
        this.mirror.upsertAccount(balances[0], nowMs);
      }

      const allAlgos = [...algoCond, ...algoOco, ...algoTrig, ...algoMove];
      const vanishedAlgos = this.mirror.replaceAllAlgoOrders(allAlgos, nowMs);
      const vanishedOrders = this.mirror.replaceAllOpenOrders(openOrders, nowMs);
      this.mirror.replaceAllPositions(positions, nowMs);

      // Reconcile vanished regular orders against recent order history
      if (vanishedOrders.length > 0) {
        const hist = await this.signedGet(creds, env, READONLY_PATHS.ordersHistory, signal).catch(() => []);
        const vanishedSet = new Set(vanishedOrders);
        for (const row of hist) {
          const ordId = typeof row.ordId === 'string' ? row.ordId : '';
          if (vanishedSet.has(ordId)) {
            this.mirror.upsertOrder(row, nowMs);
          }
        }
      }

      // Reconcile vanished algo orders against recent effective algo history
      if (vanishedAlgos.length > 0) {
        const [hCond, hOco, hTrig] = await Promise.all([
          this.signedGet(creds, env, READONLY_PATHS.algoHistoryConditional, signal).catch(() => []),
          this.signedGet(creds, env, READONLY_PATHS.algoHistoryOco, signal).catch(() => []),
          this.signedGet(creds, env, READONLY_PATHS.algoHistoryTrigger, signal).catch(() => []),
        ]);
        const vanishedSet = new Set(vanishedAlgos);
        for (const row of [...hCond, ...hOco, ...hTrig]) {
          const algoId = typeof row.algoId === 'string' ? row.algoId : '';
          if (vanishedSet.has(algoId)) {
            this.mirror.upsertAlgoOrder(row, nowMs);
          }
        }
      }

      this.mirror.markRestSynced(nowMs);
      return { ok: true, syncedAtMs: nowMs };
    } catch (err) {
      return {
        ok: false,
        syncedAtMs: nowMs,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Verify independent read-only OKX credentials via GET balance/positions/orders.
   */
  async testConnection(env: OkxEnvironment, signal?: AbortSignal): Promise<CredentialsTestResponse> {
    const startMs = this.nowFn();
    const creds = await this.credentials.resolve();
    if (!creds) {
      return {
        ok: false,
        environment: env,
        message: '未配置独立只读 OKX API Key / Secret / Passphrase。',
        latencyMs: this.nowFn() - startMs,
      };
    }

    try {
      const [balances, positions, openOrders] = await Promise.all([
        this.signedGet(creds, env, READONLY_PATHS.balance, signal),
        this.signedGet(creds, env, READONLY_PATHS.positions, signal),
        this.signedGet(creds, env, READONLY_PATHS.ordersPending, signal),
      ]);
      const totalEq = balances[0]?.totalEq ? Number(balances[0].totalEq) : 0;
      const nonZeroPos = positions.filter((p) => Number(p.pos ?? 0) !== 0).length;
      return {
        ok: true,
        environment: env,
        message: `连接成功（${env === 'live' ? '实盘' : '模拟盘'}只读校验通过）`,
        totalEqUsdt: Number.isFinite(totalEq) ? totalEq : 0,
        positionsCount: nonZeroPos,
        openOrdersCount: openOrders.length,
        latencyMs: this.nowFn() - startMs,
      };
    } catch (err) {
      return {
        ok: false,
        environment: env,
        message: err instanceof Error ? err.message : String(err),
        latencyMs: this.nowFn() - startMs,
      };
    }
  }
}
