import type { HeartbeatStatus } from '../../shared/types.js';
import type { OkxStateMirror } from '../okx/state-mirror.js';
import type { AutopilotStore } from '../store.js';
import type { EventDispatcher, MasterStatusProvider } from './dispatcher.js';

// ============================================================================
// Adaptive Heartbeat Scheduler
// - Default interval with hard [minIntervalSec, maxIntervalSec] bounds
// - Agent can adjust interval within bounds via `autopilot_set_interval`
// - Anti-stacking: skips routine heartbeat if master agent is running or compacting
// ============================================================================

export interface IntervalChangeResult {
  readonly accepted: boolean;
  readonly previousIntervalSec: number;
  readonly currentIntervalSec: number;
  readonly minIntervalSec: number;
  readonly maxIntervalSec: number;
  readonly message: string;
}

export class AdaptiveHeartbeat {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextTickAtMs: number | null = null;
  private lastTickAtMs: number | null = null;
  private started = false;
  private readonly nowFn: () => number;
  private readonly isCompactingFn: () => boolean;
  private readonly onStatusChange?: () => void;

  constructor(
    private readonly store: AutopilotStore,
    private readonly mirror: OkxStateMirror,
    private readonly dispatcher: EventDispatcher,
    private readonly statusProvider: MasterStatusProvider,
    options: {
      readonly nowFn?: () => number;
      readonly isCompactingFn?: () => boolean;
      readonly onStatusChange?: () => void;
    } = {},
  ) {
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.isCompactingFn = options.isCompactingFn ?? (() => false);
    this.onStatusChange = options.onStatusChange;
  }

  start(): void {
    this.started = true;
    this.reschedule();
  }

  stop(): void {
    this.started = false;
    this.clearTimer();
    this.nextTickAtMs = null;
    this.onStatusChange?.();
  }

  reschedule(delayMs?: number): void {
    this.clearTimer();
    const config = this.store.getConfig();
    if (!this.started || !config.enabled || config.paused || !config.masterSessionId) {
      this.nextTickAtMs = null;
      this.onStatusChange?.();
      return;
    }

    const waitMs = Math.max(1000, delayMs ?? config.currentIntervalSec * 1000);
    this.nextTickAtMs = this.nowFn() + waitMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.onTick('scheduled');
    }, waitMs);
    this.onStatusChange?.();
  }

  /**
   * Called when the master trading agent finishes an active turn.
   * Resets next heartbeat countdown when `resetTimerOnActiveTurn` is enabled.
   */
  onMasterTurnCompleted(): void {
    const config = this.store.getConfig();
    if (config.resetTimerOnActiveTurn && this.started && config.enabled && !config.paused) {
      this.reschedule();
    }
  }

  /**
   * Agent-callable interval adjustment strictly bounded by [minIntervalSec, maxIntervalSec].
   */
  async setIntervalByAgent(intervalSeconds: number, reason: string): Promise<IntervalChangeResult> {
    const config = this.store.getConfig();
    const prev = config.currentIntervalSec;
    const rounded = Math.round(intervalSeconds);

    if (!Number.isFinite(rounded) || rounded < config.minIntervalSec || rounded > config.maxIntervalSec) {
      return {
        accepted: false,
        previousIntervalSec: prev,
        currentIntervalSec: prev,
        minIntervalSec: config.minIntervalSec,
        maxIntervalSec: config.maxIntervalSec,
        message: `拒绝调整：请求间隔 ${intervalSeconds}s 超出允许范围 [${config.minIntervalSec}s, ${config.maxIntervalSec}s]。当前保持 ${prev}s。`,
      };
    }

    const cleanReason = reason.trim() || 'Agent adjusted check cadence';
    await this.store.updateConfig({
      currentIntervalSec: rounded,
      lastIntervalReason: cleanReason,
      lastIntervalSource: 'agent',
    });

    await this.dispatcher.recordTimeline({
      kind: 'interval_changed',
      severity: 'info',
      title: `主 Agent 调整巡检间隔：${prev}s → ${rounded}s`,
      detail: `理由: ${cleanReason} (合法范围 ${config.minIntervalSec}s ~ ${config.maxIntervalSec}s)`,
      deliveryMode: 'none',
    });

    this.reschedule();

    return {
      accepted: true,
      previousIntervalSec: prev,
      currentIntervalSec: rounded,
      minIntervalSec: config.minIntervalSec,
      maxIntervalSec: config.maxIntervalSec,
      message: `已将巡检间隔更新为 ${rounded}s（原 ${prev}s），理由：${cleanReason}`,
    };
  }

  /**
   * Manual immediate trigger (from Dashboard button or `/autopilot now`).
   */
  async triggerNow(): Promise<{ readonly delivered: boolean; readonly message: string }> {
    const outcome = await this.onTick('manual');
    return {
      delivered: outcome.delivered,
      message: outcome.delivered
        ? `已立即触发行情巡检（投递方式: ${outcome.mode}）`
        : `未触发巡检：${outcome.reason ?? 'unknown'}`,
    };
  }

  /**
   * Immediate one-shot wakeup triggered right after plugin startup once
   * master session is bound and autopilot is not paused.
   */
  async triggerStartupWakeup(): Promise<{ readonly delivered: boolean; readonly mode: string; readonly reason?: string }> {
    return this.onTick('startup');
  }

  private async onTick(trigger: 'scheduled' | 'manual' | 'startup'): Promise<{
    readonly delivered: boolean;
    readonly mode: 'wakeup' | 'steer' | 'queue' | 'skipped';
    readonly reason?: string;
  }> {
    const manual = trigger === 'manual';
    const startup = trigger === 'startup';
    const config = this.store.getConfig();
    const nowMs = this.nowFn();
    const prevTick = this.lastTickAtMs;

    if (!manual && (!config.enabled || config.paused || !config.masterSessionId)) {
      this.nextTickAtMs = null;
      this.onStatusChange?.();
      return { delivered: false, mode: 'skipped', reason: config.masterSessionId ? 'autopilot paused' : 'master session unbound' };
    }

    if (this.isCompactingFn()) {
      await this.dispatcher.recordTimeline({
        kind: 'heartbeat_skipped',
        severity: 'info',
        title: '定时巡检已跳过（正在执行上下文压缩）',
        detail: `当前间隔 ${config.currentIntervalSec}s，压缩完成后继续调度。`,
        deliveryMode: 'skipped',
      });
      this.reschedule();
      return { delivered: false, mode: 'skipped', reason: 'compaction in progress' };
    }

    const masterState = this.statusProvider.getMasterStatus();
    if (!manual && !startup && masterState === 'running') {
      await this.dispatcher.recordTimeline({
        kind: 'heartbeat_skipped',
        severity: 'info',
        title: '定时巡检已跳过（主 Agent 正在工作中）',
        detail: `避免重复巡检堆积，重置下一次倒计时 (${config.currentIntervalSec}s)。`,
        deliveryMode: 'skipped',
      });
      this.reschedule();
      return { delivered: false, mode: 'skipped', reason: 'master agent busy' };
    }

    const elapsedSec = prevTick !== null ? Math.round((nowMs - prevTick) / 1000) : null;
    const promptText = this.buildHeartbeatPrompt(nowMs, elapsedSec, trigger);

    this.lastTickAtMs = nowMs;
    const outcome = await this.dispatcher.dispatchDirect({
      kind: 'heartbeat_wakeup',
      title: startup
        ? '插件启动立即唤醒巡检'
        : manual
          ? '手动触发行情巡检'
          : `定时行情巡检到期 (间隔 ${config.currentIntervalSec}s)`,
      detail: startup
        ? '插件初始化完成，立即发起首次开机行情与防线巡检'
        : elapsedSec !== null
          ? `距上次巡检 ${elapsedSec}s`
          : '首次巡检触发',
      priority: 'normal',
      promptText,
      allowWhenPaused: manual,
    });

    this.reschedule();
    return outcome;
  }

  private buildHeartbeatPrompt(
    nowMs: number,
    elapsedSec: number | null,
    trigger: 'scheduled' | 'manual' | 'startup',
  ): string {
    const config = this.store.getConfig();
    const snap = this.mirror.getSnapshot();
    const activeWatches = this.store.listWatches().filter((w) => w.enabled);
    const unprotected = this.mirror.getUnprotectedPositions();

    const triggerLabel =
      trigger === 'startup' ? '插件启动立即唤醒' : trigger === 'manual' ? '手动' : '定时';
    const lines: string[] = [
      `[OKX Autopilot ${triggerLabel}行情巡检 | ${new Date(nowMs).toISOString()}]`,
      `当前巡检间隔: ${config.currentIntervalSec}s（允许自调范围: ${config.minIntervalSec}s ~ ${config.maxIntervalSec}s）${elapsedSec !== null ? ` | 距上次巡检: ${elapsedSec}s` : ''}`,
    ];

    if (snap.account) {
      lines.push(
        `只读镜像摘要: 总权益=${snap.account.totalEqUsdt.toFixed(2)} USDT | 可用=${snap.account.availEqUsdt.toFixed(2)} USDT | 未实现盈亏=${snap.account.uplUsdt.toFixed(2)} USDT | 持仓=${snap.positions.length} | 普通挂单=${snap.openOrders.length} | 算法单=${snap.algoOrders.length} | 活跃哨兵=${activeWatches.length}`,
      );
    } else {
      lines.push(`只读镜像摘要: 暂未同步账户数据（环境=${snap.environment}，凭证=${snap.credentialsConfigured ? '已配置' : '未配置'}）`);
    }

    if (unprotected.length > 0) {
      lines.push(
        `⚠️ 裸仓提示（未检测到足额交易所端止损算法单）: ${unprotected.map((p) => `${p.instId}(${p.posSide} pos=${p.pos}, tpSl=${p.tpSlStatus})`).join(', ')}`,
      );
    }

    lines.push(
      '',
      '请按主交易员 SOP 执行本轮巡检：',
      '1. 通过 OKX MCP 核验最新账户权益、持仓与所有挂单/止盈止损算法单的有效性；',
      '2. 必要时派生只读子 Agent 并行分析关键标的盘面（多周期 K 线/指标/资金费率/OI/宏观新闻/聪明钱），最终由你统一决策；',
      '3. 如需建仓或调仓，优先使用精确限价单（limit / post_only）或条件单（trigger / oco / conditional / move_order_stop），确保离线状态下账户处于完整保护之中；',
      '4. 根据最新波动率与持仓情况，按需调用 autopilot_set_interval 调整下次巡检间隔，并维护好配套的事务哨兵提醒。',
    );
    return lines.join('\n');
  }

  getStatus(): HeartbeatStatus {
    const config = this.store.getConfig();
    return {
      active: this.started && config.enabled && !config.paused && config.masterSessionId !== null,
      paused: config.paused,
      currentIntervalSec: config.currentIntervalSec,
      minIntervalSec: config.minIntervalSec,
      maxIntervalSec: config.maxIntervalSec,
      lastIntervalReason: config.lastIntervalReason,
      lastIntervalSource: config.lastIntervalSource,
      nextTickAtMs: this.nextTickAtMs,
      lastTickAtMs: this.lastTickAtMs,
    };
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
