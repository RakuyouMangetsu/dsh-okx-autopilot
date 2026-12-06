import { randomUUID } from 'node:crypto';
import type {
  CreateWatchRequest,
  UpdateWatchRequest,
} from '../../shared/protocol.js';
import type { WatchCondition, WatchRule } from '../../shared/types.js';
import type { MirrorEvent, OkxStateMirror } from '../okx/state-mirror.js';
import type { AutopilotStore } from '../store.js';
import type { EventDispatcher, TriggeredWatchEvent } from './dispatcher.js';

// ============================================================================
// 5-Category Real-Time Condition Watcher Engine (Zero LLM Token Cost)
// Evaluates price, order/algo status, position PnL/liquidation/size, account
// margin/drawdown, and absolute scheduled reminders against live mirror events.
// ============================================================================

export class ConditionWatcher {
  private unsubscribeMirror: (() => void) | null = null;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private firedOnceLock = new Set<string>();
  private lastFiredLock = new Map<string, number>();
  private readonly nowFn: () => number;
  private readonly onInstrumentsChanged?: () => void;

  constructor(
    private readonly store: AutopilotStore,
    private readonly mirror: OkxStateMirror,
    private readonly dispatcher: EventDispatcher,
    options: {
      readonly nowFn?: () => number;
      readonly onInstrumentsChanged?: () => void;
    } = {},
  ) {
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onInstrumentsChanged = options.onInstrumentsChanged;
  }

  start(): void {
    if (!this.unsubscribeMirror) {
      this.unsubscribeMirror = this.mirror.onEvent((ev) => {
        void this.evaluateMirrorEvent(ev);
      });
    }
    if (!this.scheduleTimer) {
      this.scheduleTimer = setInterval(() => {
        void this.tickScheduledAndExpiry();
      }, 1000);
    }
  }

  stop(): void {
    if (this.unsubscribeMirror) {
      this.unsubscribeMirror();
      this.unsubscribeMirror = null;
    }
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  // --- CRUD for Agent Tools & Human Dashboard ---
  async addWatch(input: CreateWatchRequest, source: 'agent' | 'human'): Promise<WatchRule> {
    const nowMs = this.nowFn();
    if (input.repeatMode === 'cooldown' && (!input.cooldownSeconds || input.cooldownSeconds < 1)) {
      throw new Error('repeatMode="cooldown" requires cooldownSeconds >= 1.');
    }
    if (
      input.condition.kind === 'price_breakout_range' &&
      input.condition.lower >= input.condition.upper
    ) {
      throw new Error('price_breakout_range requires lower < upper.');
    }

    const rule: WatchRule = {
      id: `w_${randomUUID().slice(0, 10)}`,
      category: input.category,
      condition: stripUndefined(input.condition),
      priority: input.priority,
      repeatMode: input.repeatMode,
      ...(input.repeatMode === 'cooldown' && input.cooldownSeconds !== undefined
        ? { cooldownSeconds: input.cooldownSeconds }
        : {}),
      ...(input.expiresAtMs !== undefined ? { expiresAtMs: input.expiresAtMs } : {}),
      note: input.note.trim(),
      source,
      enabled: true,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      triggerCount: 0,
    };

    const saved = await this.store.putWatch(rule);
    this.onInstrumentsChanged?.();
    return saved;
  }

  async updateWatch(id: string, patch: UpdateWatchRequest): Promise<WatchRule | null> {
    const existing = this.store.getWatch(id);
    if (!existing) return null;

    const nextRepeat = patch.repeatMode ?? existing.repeatMode;
    const nextCooldown =
      nextRepeat === 'cooldown'
        ? (patch.cooldownSeconds ?? existing.cooldownSeconds ?? 60)
        : undefined;
    const nextExpiresAt =
      patch.expiresAtMs === null ? undefined : (patch.expiresAtMs ?? existing.expiresAtMs);

    const updated: WatchRule = {
      id: existing.id,
      category: existing.category,
      condition: stripUndefined(patch.condition ?? existing.condition),
      priority: patch.priority ?? existing.priority,
      repeatMode: nextRepeat,
      ...(nextCooldown !== undefined ? { cooldownSeconds: nextCooldown } : {}),
      ...(nextExpiresAt !== undefined ? { expiresAtMs: nextExpiresAt } : {}),
      note: patch.note !== undefined ? patch.note.trim() : existing.note,
      source: existing.source,
      enabled: patch.enabled ?? existing.enabled,
      createdAtMs: existing.createdAtMs,
      updatedAtMs: this.nowFn(),
      ...(existing.lastTriggeredAtMs !== undefined
        ? { lastTriggeredAtMs: existing.lastTriggeredAtMs }
        : {}),
      triggerCount: existing.triggerCount,
    };

    if (updated.enabled) {
      this.firedOnceLock.delete(updated.id);
    }
    const saved = await this.store.putWatch(updated);
    this.onInstrumentsChanged?.();
    return saved;
  }

  async removeWatch(id: string): Promise<boolean> {
    this.firedOnceLock.delete(id);
    this.lastFiredLock.delete(id);
    const removed = await this.store.deleteWatch(id);
    if (removed) {
      this.onInstrumentsChanged?.();
    }
    return removed;
  }

  async clearAllWatches(): Promise<number> {
    const all = this.store.listWatches();
    let count = 0;
    for (const w of all) {
      this.firedOnceLock.delete(w.id);
      this.lastFiredLock.delete(w.id);
      if (await this.store.deleteWatch(w.id)) {
        count += 1;
      }
    }
    if (count > 0) {
      this.onInstrumentsChanged?.();
    }
    return count;
  }

  listWatches(filter?: { readonly enabledOnly?: boolean; readonly category?: string }): WatchRule[] {
    let list = this.store.listWatches();
    if (filter?.enabledOnly) {
      list = list.filter((w) => w.enabled);
    }
    if (filter?.category) {
      list = list.filter((w) => w.category === filter.category);
    }
    return list;
  }

  getWatchedInstruments(): string[] {
    const set = new Set<string>();
    for (const w of this.store.listWatches()) {
      if (!w.enabled) continue;
      const inst = extractConditionInstrument(w.condition);
      if (inst) set.add(inst);
    }
    return Array.from(set);
  }

  // --- Scheduled Reminders & Expiration Tick ---
  async tickScheduledAndExpiry(): Promise<void> {
    const nowMs = this.nowFn();
    for (const rule of this.store.listWatches()) {
      if (!rule.enabled) continue;

      if (rule.expiresAtMs !== undefined && nowMs >= rule.expiresAtMs) {
        await this.store.putWatch({ ...rule, enabled: false, updatedAtMs: nowMs });
        continue;
      }

      if (rule.condition.kind === 'scheduled_reminder' && nowMs >= rule.condition.triggerAtMs) {
        if (!this.canFire(rule, nowMs)) continue;
        await this.fireRule(
          rule,
          `定时事务提醒到期 (${new Date(rule.condition.triggerAtMs).toISOString()})`,
          `当前时间 ${new Date(nowMs).toISOString()}`,
          nowMs,
        );
      }
    }
  }

  // --- Real-Time Mirror Event Evaluation ---
  async evaluateMirrorEvent(event: MirrorEvent): Promise<void> {
    const nowMs = this.nowFn();
    const rules = this.store.listWatches();

    for (const rule of rules) {
      if (!rule.enabled) continue;
      if (rule.expiresAtMs !== undefined && nowMs >= rule.expiresAtMs) {
        await this.store.putWatch({ ...rule, enabled: false, updatedAtMs: nowMs });
        continue;
      }
      if (!this.canFire(rule, nowMs)) continue;

      const match = this.matchCondition(rule.condition, event, nowMs);
      if (match) {
        await this.fireRule(rule, match.summary, match.snapshotText, nowMs);
      }
    }
  }

  private canFire(rule: WatchRule, nowMs: number): boolean {
    if (rule.repeatMode === 'once' && (rule.triggerCount > 0 || this.firedOnceLock.has(rule.id))) {
      return false;
    }
    if (rule.repeatMode === 'cooldown' && rule.cooldownSeconds !== undefined) {
      const lastMs = this.lastFiredLock.get(rule.id) ?? rule.lastTriggeredAtMs;
      if (lastMs !== undefined) {
        return nowMs - lastMs >= rule.cooldownSeconds * 1000;
      }
    }
    return true;
  }

  private async fireRule(
    rule: WatchRule,
    summary: string,
    snapshotText: string,
    nowMs: number,
  ): Promise<void> {
    // Synchronously lock state before async persistence to prevent double-firing on rapid WS ticks
    if (rule.repeatMode === 'once') {
      this.firedOnceLock.add(rule.id);
    }
    this.lastFiredLock.set(rule.id, nowMs);

    const triggered: TriggeredWatchEvent = {
      watchId: rule.id,
      category: rule.category,
      priority: rule.priority,
      summary,
      note: rule.note,
      snapshotText,
      triggeredAtMs: nowMs,
    };
    this.dispatcher.enqueueWatchEvent(triggered);

    const nextEnabled = rule.repeatMode === 'once' ? false : rule.enabled;
    await this.store.putWatch({
      ...rule,
      enabled: nextEnabled,
      lastTriggeredAtMs: nowMs,
      triggerCount: rule.triggerCount + 1,
      updatedAtMs: nowMs,
    });
  }

  private matchCondition(
    cond: WatchCondition,
    event: MirrorEvent,
    nowMs: number,
  ): { readonly summary: string; readonly snapshotText: string } | null {
    switch (cond.kind) {
      case 'price_gte': {
        if (event.type !== 'ticker_updated' || event.ticker.instId !== cond.instId) return null;
        const px = cond.priceField === 'mark' ? event.ticker.markPx : event.ticker.last;
        if (px === null || px < cond.threshold) return null;
        return {
          summary: `${cond.instId} ${cond.priceField} 价达到 ${px} (>= ${cond.threshold})`,
          snapshotText: `last=${event.ticker.last}, mark=${event.ticker.markPx ?? 'N/A'}`,
        };
      }

      case 'price_lte': {
        if (event.type !== 'ticker_updated' || event.ticker.instId !== cond.instId) return null;
        const px = cond.priceField === 'mark' ? event.ticker.markPx : event.ticker.last;
        if (px === null || px > cond.threshold) return null;
        return {
          summary: `${cond.instId} ${cond.priceField} 价跌至 ${px} (<= ${cond.threshold})`,
          snapshotText: `last=${event.ticker.last}, mark=${event.ticker.markPx ?? 'N/A'}`,
        };
      }

      case 'price_breakout_range': {
        if (event.type !== 'ticker_updated' || event.ticker.instId !== cond.instId) return null;
        const px = cond.priceField === 'mark' ? event.ticker.markPx : event.ticker.last;
        if (px === null) return null;
        if (px >= cond.upper) {
          return {
            summary: `${cond.instId} 向上突破区间 [${cond.lower}, ${cond.upper}]，现价 ${px}`,
            snapshotText: `last=${event.ticker.last}, mark=${event.ticker.markPx ?? 'N/A'}`,
          };
        }
        if (px <= cond.lower) {
          return {
            summary: `${cond.instId} 向下跌破区间 [${cond.lower}, ${cond.upper}]，现价 ${px}`,
            snapshotText: `last=${event.ticker.last}, mark=${event.ticker.markPx ?? 'N/A'}`,
          };
        }
        return null;
      }

      case 'pct_change_window': {
        if (event.type !== 'ticker_updated' || event.ticker.instId !== cond.instId) return null;
        const pct = this.mirror.getPriceChangePct(cond.instId, cond.windowSeconds, nowMs);
        if (pct === null) return null;
        const hit =
          (cond.direction === 'up' && pct >= cond.thresholdPct) ||
          (cond.direction === 'down' && pct <= -cond.thresholdPct) ||
          (cond.direction === 'both' && Math.abs(pct) >= cond.thresholdPct);
        if (!hit) return null;
        return {
          summary: `${cond.instId} 在 ${cond.windowSeconds}s 内波动 ${pct.toFixed(2)}% (阈值 ${cond.thresholdPct}%)`,
          snapshotText: `last=${event.ticker.last}, window=${cond.windowSeconds}s, change=${pct.toFixed(2)}%`,
        };
      }

      case 'order_status': {
        if (event.type === 'order_changed') {
          const o = event.order;
          if (cond.algoId) return null;
          if (cond.ordId && o.ordId !== cond.ordId) return null;
          if (cond.instId && o.instId !== cond.instId) return null;
          if (!cond.targetStates.includes(o.state as any)) return null;
          if (event.previousState === o.state) return null;
          return {
            summary: `挂单 ${o.instId} (${o.side} ${o.ordType}) 状态变更为 ${o.state} (ordId=${o.ordId})`,
            snapshotText: `px=${o.px ?? 'market'}, avgPx=${o.avgPx ?? 'N/A'}, filled=${o.accFillSz}/${o.sz}`,
          };
        }
        if (event.type === 'algo_order_changed') {
          const a = event.algoOrder;
          if (cond.ordId) return null;
          if (cond.algoId && a.algoId !== cond.algoId) return null;
          if (cond.instId && a.instId !== cond.instId) return null;
          if (!cond.targetStates.includes(a.state as any)) return null;
          if (event.previousState === a.state) return null;
          return {
            summary: `算法委托 ${a.instId} (${a.ordType} ${a.side}) 状态变更为 ${a.state} (algoId=${a.algoId})`,
            snapshotText: `tp=${a.tpTriggerPx ?? '-'}, sl=${a.slTriggerPx ?? '-'}, trigger=${a.triggerPx ?? '-'}`,
          };
        }
        return null;
      }

      case 'position_upl_threshold': {
        if (event.type !== 'position_changed') return null;
        const p = event.position;
        if (p.pos === 0 || p.instId !== cond.instId) return null;
        if (cond.posSide && p.posSide !== cond.posSide) return null;
        const val = cond.metric === 'upl_usdt' ? p.uplUsdt : p.uplRatioPct;
        const hit = cond.operator === 'gte' ? val >= cond.threshold : val <= cond.threshold;
        if (!hit) return null;
        return {
          summary: `${p.instId} 持仓 ${cond.metric}=${val.toFixed(2)} 触发阈值 (${cond.operator} ${cond.threshold})`,
          snapshotText: `pos=${p.pos}, avgPx=${p.avgPx}, mark=${p.markPx}, upl=${p.uplUsdt.toFixed(2)} USDT (${p.uplRatioPct.toFixed(2)}%)`,
        };
      }

      case 'position_liq_distance': {
        if (event.type !== 'position_changed') return null;
        const p = event.position;
        if (p.pos === 0 || p.liqDistancePct === null) return null;
        if (cond.instId && p.instId !== cond.instId) return null;
        if (p.liqDistancePct > cond.maxDistancePct) return null;
        return {
          summary: `强平距离预警：${p.instId} 距强平价仅 ${p.liqDistancePct.toFixed(2)}% (<= ${cond.maxDistancePct}%)`,
          snapshotText: `pos=${p.pos}, mark=${p.markPx}, liqPx=${p.liqPx}, lever=${p.lever}x, tpSl=${p.tpSlStatus}`,
        };
      }

      case 'position_size_change': {
        if (event.type !== 'position_changed') return null;
        const p = event.position;
        if (p.instId !== cond.instId) return null;
        if (cond.posSide && p.posSide !== cond.posSide) return null;
        if (p.pos === event.previousPos) return null;
        return {
          summary: `${p.instId} 持仓数量变化：${event.previousPos} -> ${p.pos}`,
          snapshotText: `posSide=${p.posSide}, avgPx=${p.avgPx}, mark=${p.markPx}, tpSl=${p.tpSlStatus}`,
        };
      }

      case 'account_mgn_ratio': {
        if (event.type !== 'account_updated') return null;
        const ratio = event.account.mgnRatioPct;
        if (ratio === null || ratio > cond.minMarginRatioPct) return null;
        return {
          summary: `账户维持保证金率预警：${ratio.toFixed(1)}% (<= ${cond.minMarginRatioPct}%)`,
          snapshotText: `totalEq=${event.account.totalEqUsdt.toFixed(2)} USDT, upl=${event.account.uplUsdt.toFixed(2)} USDT`,
        };
      }

      case 'account_equity_drawdown': {
        if (event.type !== 'account_updated') return null;
        const dd = this.mirror.getEquityDrawdownPct(cond.windowSeconds, nowMs);
        if (dd === null || dd < cond.maxDrawdownPct) return null;
        return {
          summary: `账户权益在 ${cond.windowSeconds}s 内回撤 ${dd.toFixed(2)}% (>= ${cond.maxDrawdownPct}%)`,
          snapshotText: `totalEq=${event.account.totalEqUsdt.toFixed(2)} USDT, drawdown=${dd.toFixed(2)}%`,
        };
      }

      case 'scheduled_reminder':
        return null;
    }
  }
}

export function extractConditionInstrument(cond: WatchCondition): string | null {
  switch (cond.kind) {
    case 'price_gte':
    case 'price_lte':
    case 'price_breakout_range':
    case 'pct_change_window':
    case 'position_upl_threshold':
    case 'position_size_change':
      return cond.instId;
    case 'order_status':
    case 'position_liq_distance':
      return cond.instId ?? null;
    case 'account_mgn_ratio':
    case 'account_equity_drawdown':
    case 'scheduled_reminder':
      return null;
  }
}

function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
