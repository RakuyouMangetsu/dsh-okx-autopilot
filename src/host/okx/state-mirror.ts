import type {
  AccountSnapshot,
  AlgoOrderSnapshot,
  OkxEnvironment,
  OkxLiveSnapshot,
  OrderSnapshot,
  PositionSnapshot,
  TickerSnapshot,
  TpSlCoverageStatus,
  WsChannelStatus,
} from '../../shared/types.js';

// ============================================================================
// In-Memory OKX Live Read-Only State Mirror
// Computes real-time liquidation distance, TP/SL protection coverage, rolling
// price/equity windows, and emits typed state-change events for the Watcher.
// ============================================================================

export type MirrorEvent =
  | { readonly type: 'ticker_updated'; readonly ticker: TickerSnapshot }
  | { readonly type: 'account_updated'; readonly account: AccountSnapshot }
  | {
      readonly type: 'order_changed';
      readonly order: OrderSnapshot;
      readonly previousState: string | null;
    }
  | {
      readonly type: 'algo_order_changed';
      readonly algoOrder: AlgoOrderSnapshot;
      readonly previousState: string | null;
    }
  | {
      readonly type: 'position_changed';
      readonly position: PositionSnapshot;
      readonly previousPos: number;
    };

export interface PriceSample {
  readonly tsMs: number;
  readonly price: number;
}

export interface EquitySample {
  readonly tsMs: number;
  readonly equity: number;
}

const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_SAMPLES_PER_SERIES = 2000;

export class OkxStateMirror {
  private environment: OkxEnvironment = 'live';
  private credentialsConfigured = false;
  private channels = new Map<'public' | 'private' | 'business', WsChannelStatus>([
    ['public', { channel: 'public', state: 'disconnected', latencyMs: null, lastMessageAtMs: null, lastError: null }],
    ['private', { channel: 'private', state: 'disconnected', latencyMs: null, lastMessageAtMs: null, lastError: null }],
    ['business', { channel: 'business', state: 'disconnected', latencyMs: null, lastMessageAtMs: null, lastError: null }],
  ]);

  private account: AccountSnapshot | null = null;
  private rawPositions = new Map<string, Omit<PositionSnapshot, 'tpSlStatus' | 'linkedAlgoIds' | 'stopLossTriggerPx' | 'takeProfitTriggerPx'>>();
  private positions = new Map<string, PositionSnapshot>();
  private openOrders = new Map<string, OrderSnapshot>();
  private algoOrders = new Map<string, AlgoOrderSnapshot>();
  private tickers = new Map<string, TickerSnapshot>();

  private priceHistory = new Map<string, PriceSample[]>();
  private equityHistory: EquitySample[] = [];
  private lastRestSyncAtMs: number | null = null;

  private eventListeners = new Set<(event: MirrorEvent) => void>();
  private changeListeners = new Set<() => void>();

  onEvent(listener: (event: MirrorEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private emitEvent(event: MirrorEvent): void {
    for (const fn of this.eventListeners) {
      try {
        fn(event);
      } catch {
        // Isolate listener error
      }
    }
  }

  private emitChange(): void {
    for (const fn of this.changeListeners) {
      try {
        fn();
      } catch {
        // Isolate listener error
      }
    }
  }

  setEnvironment(env: OkxEnvironment): void {
    if (this.environment !== env) {
      this.environment = env;
      this.resetPrivateState();
      this.emitChange();
    }
  }

  setCredentialsConfigured(configured: boolean): void {
    if (this.credentialsConfigured !== configured) {
      this.credentialsConfigured = configured;
      if (!configured) {
        this.resetPrivateState();
      }
      this.emitChange();
    }
  }

  resetPrivateState(): void {
    this.account = null;
    this.rawPositions.clear();
    this.positions.clear();
    this.openOrders.clear();
    this.algoOrders.clear();
    this.equityHistory = [];
    this.lastRestSyncAtMs = null;
  }

  updateChannelStatus(status: WsChannelStatus): void {
    this.channels.set(status.channel, status);
    this.emitChange();
  }

  markRestSynced(nowMs: number = Date.now()): void {
    this.lastRestSyncAtMs = nowMs;
    this.emitChange();
  }

  // --- Ticker / Mark Price ingestion ---
  upsertTicker(raw: Record<string, unknown>, nowMs: number = Date.now()): void {
    const instId = str(raw.instId);
    if (!instId) return;
    const prev = this.tickers.get(instId);
    const last = num(raw.last) ?? prev?.last;
    if (last === null || last === undefined) return;

    const open24h = num(raw.open24h) ?? prev?.open24h ?? null;
    const chg24hPct = open24h && open24h > 0 ? ((last - open24h) / open24h) * 100 : prev?.chg24hPct ?? null;

    const ticker: TickerSnapshot = {
      instId,
      last,
      markPx: num(raw.markPx) ?? prev?.markPx ?? null,
      bidPx: num(raw.bidPx) ?? prev?.bidPx ?? null,
      askPx: num(raw.askPx) ?? prev?.askPx ?? null,
      open24h,
      chg24hPct,
      updatedAtMs: num(raw.ts) ?? nowMs,
    };

    this.tickers.set(instId, ticker);
    this.recordPriceSample(instId, ticker.updatedAtMs, ticker.last);
    this.emitEvent({ type: 'ticker_updated', ticker });
    this.emitChange();
  }

  upsertMarkPrice(raw: Record<string, unknown>, nowMs: number = Date.now()): void {
    const instId = str(raw.instId);
    const markPx = num(raw.markPx);
    if (!instId || markPx === null) return;
    const prev = this.tickers.get(instId);
    const ticker: TickerSnapshot = {
      instId,
      last: prev?.last ?? markPx,
      markPx,
      bidPx: prev?.bidPx ?? null,
      askPx: prev?.askPx ?? null,
      open24h: prev?.open24h ?? null,
      chg24hPct: prev?.chg24hPct ?? null,
      updatedAtMs: num(raw.ts) ?? nowMs,
    };
    this.tickers.set(instId, ticker);
    this.emitEvent({ type: 'ticker_updated', ticker });
    this.emitChange();
  }

  private recordPriceSample(instId: string, tsMs: number, price: number): void {
    let arr = this.priceHistory.get(instId);
    if (!arr) {
      arr = [];
      this.priceHistory.set(instId, arr);
    }
    const lastSample = arr[arr.length - 1];
    // Sample at most once per second unless price changed meaningfully
    if (lastSample && tsMs - lastSample.tsMs < 1000 && lastSample.price === price) {
      return;
    }
    arr.push({ tsMs, price });
    const cutoff = tsMs - MAX_WINDOW_MS;
    while (arr.length > MAX_SAMPLES_PER_SERIES || (arr.length > 1 && arr[0]!.tsMs < cutoff)) {
      arr.shift();
    }
  }

  getPriceChangePct(instId: string, windowSeconds: number, nowMs: number = Date.now()): number | null {
    const arr = this.priceHistory.get(instId);
    if (!arr || arr.length < 2) return null;
    const latest = arr[arr.length - 1]!;
    const targetTs = nowMs - windowSeconds * 1000;
    // Find earliest sample at or after targetTs, or closest before it
    let baseline: PriceSample | null = null;
    for (let i = arr.length - 1; i >= 0; i--) {
      const s = arr[i]!;
      baseline = s;
      if (s.tsMs <= targetTs) {
        break;
      }
    }
    if (!baseline || baseline.price <= 0) return null;
    return ((latest.price - baseline.price) / baseline.price) * 100;
  }

  // --- Account ingestion ---
  upsertAccount(raw: Record<string, unknown>, nowMs: number = Date.now()): void {
    const totalEqUsdt = num(raw.totalEq) ?? 0;
    const details = Array.isArray(raw.details) ? (raw.details as Record<string, unknown>[]) : [];
    const usdtDetail = details.find((d) => str(d.ccy) === 'USDT');
    const availEqUsdt = num(raw.availEq) ?? num(usdtDetail?.availEq) ?? num(usdtDetail?.availBal) ?? 0;
    const uplUsdt = num(raw.upl) ?? num(raw.isoEq) ?? 0;
    const rawMgnRatio = num(raw.mgnRatio);
    // OKX returns mgnRatio as decimal ratio (e.g. "3.5" = 350%)
    const mgnRatioPct = rawMgnRatio !== null && rawMgnRatio > 0 ? rawMgnRatio * 100 : null;

    const account: AccountSnapshot = {
      totalEqUsdt,
      availEqUsdt,
      uplUsdt,
      mgnRatioPct,
      imrUsdt: num(raw.imr) ?? 0,
      mmrUsdt: num(raw.mmr) ?? 0,
      updatedAtMs: num(raw.uTime) ?? nowMs,
    };

    this.account = account;
    this.recordEquitySample(account.updatedAtMs, account.totalEqUsdt);
    this.emitEvent({ type: 'account_updated', account });
    this.emitChange();
  }

  private recordEquitySample(tsMs: number, equity: number): void {
    if (equity <= 0) return;
    this.equityHistory.push({ tsMs, equity });
    const cutoff = tsMs - MAX_WINDOW_MS;
    while (
      this.equityHistory.length > MAX_SAMPLES_PER_SERIES ||
      (this.equityHistory.length > 1 && this.equityHistory[0]!.tsMs < cutoff)
    ) {
      this.equityHistory.shift();
    }
  }

  getEquityDrawdownPct(windowSeconds: number, nowMs: number = Date.now()): number | null {
    if (this.equityHistory.length < 2) return null;
    const cutoff = nowMs - windowSeconds * 1000;
    let peak = 0;
    for (const s of this.equityHistory) {
      if (s.tsMs >= cutoff && s.equity > peak) {
        peak = s.equity;
      }
    }
    const latest = this.equityHistory[this.equityHistory.length - 1]!.equity;
    if (peak <= 0) return null;
    const dd = ((peak - latest) / peak) * 100;
    return Math.max(0, dd);
  }

  // --- Position ingestion ---
  upsertPosition(raw: Record<string, unknown>, nowMs: number = Date.now()): void {
    const instId = str(raw.instId);
    if (!instId) return;
    const posSide = normalizePosSide(str(raw.posSide));
    const mgnMode = str(raw.mgnMode) === 'isolated' ? 'isolated' : 'cross';
    const posId = str(raw.posId) ?? `${instId}:${mgnMode}:${posSide}`;
    const pos = num(raw.pos) ?? 0;

    const prev = this.positions.get(posId);
    const previousPos = prev?.pos ?? 0;

    if (pos === 0) {
      this.rawPositions.delete(posId);
      const removed = this.positions.get(posId);
      this.positions.delete(posId);
      if (removed && previousPos !== 0) {
        const closedSnapshot: PositionSnapshot = {
          ...removed,
          pos: 0,
          availPos: 0,
          notionalUsd: 0,
          updatedAtMs: num(raw.uTime) ?? nowMs,
        };
        this.emitEvent({ type: 'position_changed', position: closedSnapshot, previousPos });
      }
      this.emitChange();
      return;
    }

    const markPx = num(raw.markPx) ?? this.tickers.get(instId)?.markPx ?? num(raw.last) ?? num(raw.avgPx) ?? 0;
    const liqPxRaw = num(raw.liqPx);
    const liqPx = liqPxRaw !== null && liqPxRaw > 0 ? liqPxRaw : null;
    const liqDistancePct =
      liqPx !== null && markPx > 0 ? (Math.abs(markPx - liqPx) / markPx) * 100 : null;

    const uplRatioRaw = num(raw.uplRatio);
    const basePos = {
      posId,
      instId,
      instType: str(raw.instType) ?? 'SWAP',
      mgnMode,
      posSide,
      pos,
      availPos: num(raw.availPos) ?? Math.abs(pos),
      avgPx: num(raw.avgPx) ?? 0,
      markPx,
      liqPx,
      liqDistancePct,
      lever: num(raw.lever) ?? 1,
      uplUsdt: num(raw.upl) ?? 0,
      uplRatioPct: uplRatioRaw !== null ? uplRatioRaw * 100 : 0,
      notionalUsd: num(raw.notionalUsd) ?? 0,
      updatedAtMs: num(raw.uTime) ?? nowMs,
    } as const;

    this.rawPositions.set(posId, basePos);
    const enriched = this.enrichPositionCoverage(basePos);
    this.positions.set(posId, enriched);

    this.emitEvent({ type: 'position_changed', position: enriched, previousPos });
    this.emitChange();
  }

  replaceAllPositions(raws: readonly Record<string, unknown>[], nowMs: number = Date.now()): void {
    const incomingIds = new Set<string>();
    for (const raw of raws) {
      const pos = num(raw.pos) ?? 0;
      if (pos === 0) continue;
      const instId = str(raw.instId);
      if (!instId) continue;
      const posSide = normalizePosSide(str(raw.posSide));
      const mgnMode = str(raw.mgnMode) === 'isolated' ? 'isolated' : 'cross';
      const posId = str(raw.posId) ?? `${instId}:${mgnMode}:${posSide}`;
      incomingIds.add(posId);
      this.upsertPosition(raw, nowMs);
    }
    // Emit closed events for positions that vanished while offline
    for (const [posId, prev] of Array.from(this.positions.entries())) {
      if (!incomingIds.has(posId)) {
        this.rawPositions.delete(posId);
        this.positions.delete(posId);
        this.emitEvent({
          type: 'position_changed',
          position: { ...prev, pos: 0, availPos: 0, notionalUsd: 0, updatedAtMs: nowMs },
          previousPos: prev.pos,
        });
      }
    }
    this.emitChange();
  }

  // --- Regular Order ingestion ---
  upsertOrder(raw: Record<string, unknown>, nowMs: number = Date.now()): void {
    const ordId = str(raw.ordId);
    const instId = str(raw.instId);
    if (!ordId || !instId) return;

    const prev = this.openOrders.get(ordId);
    const state = str(raw.state) ?? 'live';
    const attachAlgoOrds = Array.isArray(raw.attachAlgoOrds) ? raw.attachAlgoOrds : [];

    const order: OrderSnapshot = {
      ordId,
      clOrdId: str(raw.clOrdId) ?? undefined,
      instId,
      instType: str(raw.instType) ?? 'SWAP',
      side: str(raw.side) === 'sell' ? 'sell' : 'buy',
      posSide: normalizePosSide(str(raw.posSide)),
      ordType: str(raw.ordType) ?? 'limit',
      tdMode: str(raw.tdMode) ?? 'cross',
      px: num(raw.px),
      sz: num(raw.sz) ?? 0,
      accFillSz: num(raw.accFillSz) ?? 0,
      avgPx: num(raw.avgPx),
      state,
      reduceOnly: raw.reduceOnly === true || raw.reduceOnly === 'true',
      attachAlgoOrdsCount: attachAlgoOrds.length,
      updatedAtMs: num(raw.uTime) ?? nowMs,
    };

    if (isTerminalOrderState(state)) {
      this.openOrders.delete(ordId);
    } else {
      this.openOrders.set(ordId, order);
    }

    this.recomputeAllPositionCoverage();
    this.emitEvent({ type: 'order_changed', order, previousState: prev?.state ?? null });
    this.emitChange();
  }

  replaceAllOpenOrders(raws: readonly Record<string, unknown>[], nowMs: number = Date.now()): string[] {
    const incomingIds = new Set<string>();
    for (const raw of raws) {
      const ordId = str(raw.ordId);
      if (!ordId) continue;
      incomingIds.add(ordId);
      this.upsertOrder(raw, nowMs);
    }
    const vanishedIds: string[] = [];
    for (const [ordId] of Array.from(this.openOrders.entries())) {
      if (!incomingIds.has(ordId)) {
        vanishedIds.push(ordId);
        this.openOrders.delete(ordId);
      }
    }
    this.recomputeAllPositionCoverage();
    this.emitChange();
    return vanishedIds;
  }

  // --- Algo Order (TP/SL, OCO, Trigger, Trailing Stop) ingestion ---
  upsertAlgoOrder(raw: Record<string, unknown>, nowMs: number = Date.now()): void {
    const algoId = str(raw.algoId);
    const instId = str(raw.instId);
    if (!algoId || !instId) return;

    const prev = this.algoOrders.get(algoId);
    const state = str(raw.state) ?? 'live';

    const algo: AlgoOrderSnapshot = {
      algoId,
      instId,
      instType: str(raw.instType) ?? 'SWAP',
      ordType: str(raw.ordType) ?? 'conditional',
      side: str(raw.side) === 'sell' ? 'sell' : 'buy',
      posSide: normalizePosSide(str(raw.posSide)),
      tdMode: str(raw.tdMode) ?? 'cross',
      sz: num(raw.sz),
      closeFraction: str(raw.closeFraction),
      tpTriggerPx: num(raw.tpTriggerPx),
      tpOrdPx: num(raw.tpOrdPx),
      slTriggerPx: num(raw.slTriggerPx),
      slOrdPx: num(raw.slOrdPx),
      triggerPx: num(raw.triggerPx),
      callbackRatio: num(raw.callbackRatio),
      state,
      reduceOnly: raw.reduceOnly === true || raw.reduceOnly === 'true',
      updatedAtMs: num(raw.uTime) ?? num(raw.cTime) ?? nowMs,
    };

    if (isTerminalAlgoState(state)) {
      this.algoOrders.delete(algoId);
    } else {
      this.algoOrders.set(algoId, algo);
    }

    this.recomputeAllPositionCoverage();
    this.emitEvent({ type: 'algo_order_changed', algoOrder: algo, previousState: prev?.state ?? null });
    this.emitChange();
  }

  replaceAllAlgoOrders(raws: readonly Record<string, unknown>[], nowMs: number = Date.now()): string[] {
    const incomingIds = new Set<string>();
    for (const raw of raws) {
      const algoId = str(raw.algoId);
      if (!algoId) continue;
      incomingIds.add(algoId);
      this.upsertAlgoOrder(raw, nowMs);
    }
    const vanishedIds: string[] = [];
    for (const [algoId] of Array.from(this.algoOrders.entries())) {
      if (!incomingIds.has(algoId)) {
        vanishedIds.push(algoId);
        this.algoOrders.delete(algoId);
      }
    }
    this.recomputeAllPositionCoverage();
    this.emitChange();
    return vanishedIds;
  }

  // --- TP/SL Protection Coverage Computation ---
  private recomputeAllPositionCoverage(): void {
    for (const [posId, base] of this.rawPositions.entries()) {
      this.positions.set(posId, this.enrichPositionCoverage(base));
    }
  }

  private enrichPositionCoverage(
    base: Omit<PositionSnapshot, 'tpSlStatus' | 'linkedAlgoIds' | 'stopLossTriggerPx' | 'takeProfitTriggerPx'>,
  ): PositionSnapshot {
    const expectedCloseSide: 'buy' | 'sell' =
      base.posSide === 'long'
        ? 'sell'
        : base.posSide === 'short'
          ? 'buy'
          : base.pos >= 0
            ? 'sell'
            : 'buy';

    const linkedAlgoIds: string[] = [];
    let slTriggerPx: number | null = null;
    let tpTriggerPx: number | null = null;
    let hasFullSl = false;
    let coveredSlSize = 0;

    for (const algo of this.algoOrders.values()) {
      if (algo.instId !== base.instId) continue;
      if (algo.side !== expectedCloseSide) continue;
      if (base.posSide !== 'net' && algo.posSide !== base.posSide) continue;

      const isStopLoss =
        (algo.slTriggerPx !== null && algo.slTriggerPx > 0) ||
        algo.ordType === 'move_order_stop';
      const isTakeProfit = algo.tpTriggerPx !== null && algo.tpTriggerPx > 0;

      if (!isStopLoss && !isTakeProfit) continue;

      linkedAlgoIds.push(algo.algoId);
      if (isStopLoss) {
        if (algo.slTriggerPx !== null && algo.slTriggerPx > 0 && slTriggerPx === null) {
          slTriggerPx = algo.slTriggerPx;
        }
        if (algo.closeFraction === '1') {
          hasFullSl = true;
        } else if (algo.sz !== null) {
          coveredSlSize += algo.sz;
        }
      }
      if (isTakeProfit && tpTriggerPx === null) {
        tpTriggerPx = algo.tpTriggerPx;
      }
    }

    const absPos = Math.abs(base.pos);
    let tpSlStatus: TpSlCoverageStatus = 'unprotected';
    if (hasFullSl || (coveredSlSize >= absPos && absPos > 0)) {
      tpSlStatus = 'protected';
    } else if (coveredSlSize > 0) {
      tpSlStatus = 'partial';
    }

    return {
      ...base,
      tpSlStatus,
      linkedAlgoIds,
      stopLossTriggerPx: slTriggerPx,
      takeProfitTriggerPx: tpTriggerPx,
    };
  }

  // --- Read Accessors ---
  getSnapshot(): OkxLiveSnapshot {
    const positions = Array.from(this.positions.values());
    const unprotectedPositionsCount = positions.filter((p) => p.tpSlStatus !== 'protected').length;
    const tickersObj: Record<string, TickerSnapshot> = {};
    for (const [k, v] of this.tickers.entries()) {
      tickersObj[k] = v;
    }

    return {
      environment: this.environment,
      credentialsConfigured: this.credentialsConfigured,
      channels: Array.from(this.channels.values()),
      account: this.account,
      positions,
      openOrders: Array.from(this.openOrders.values()),
      algoOrders: Array.from(this.algoOrders.values()),
      tickers: tickersObj,
      lastRestSyncAtMs: this.lastRestSyncAtMs,
      unprotectedPositionsCount,
    };
  }

  getUnprotectedPositions(): PositionSnapshot[] {
    return Array.from(this.positions.values()).filter((p) => p.tpSlStatus !== 'protected');
  }

  getReferencedInstruments(): string[] {
    const set = new Set<string>();
    for (const p of this.positions.values()) set.add(p.instId);
    for (const o of this.openOrders.values()) set.add(o.instId);
    for (const a of this.algoOrders.values()) set.add(a.instId);
    return Array.from(set);
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim().length > 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizePosSide(v: string | null): 'net' | 'long' | 'short' {
  if (v === 'long' || v === 'short') return v;
  return 'net';
}

function isTerminalOrderState(state: string): boolean {
  return state === 'filled' || state === 'canceled' || state === 'mmp_canceled';
}

function isTerminalAlgoState(state: string): boolean {
  return (
    state === 'effective' ||
    state === 'canceled' ||
    state === 'order_failed' ||
    state === 'partially_effective'
  );
}
