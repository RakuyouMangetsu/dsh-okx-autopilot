import type {
  CompactionAgentContext,
  CompactionService,
  DshAgent,
  HostContext,
  TokenMeterService,
} from '../../shared/dsh-contracts.js';
import type { CompactionState } from '../../shared/types.js';
import type { OkxStateMirror } from '../okx/state-mirror.js';
import type { AutopilotStore } from '../store.js';
import type { EventDispatcher } from './dispatcher.js';

// ============================================================================
// Context Pressure Monitor & Safe Compaction Negotiation Coordinator
// Flow:
//   normal -> (ratio >= warnThreshold) -> awaiting_decision
//     * Agent chooses delay -> delayed -> (timer or criticalThreshold) -> pre_compact_check
//     * Agent verifies TP/SL & chooses compact_after_turn -> pending_idle_compact
//   pending_idle_compact + Master becomes idle -> compacting -> compactNow() -> normal
// ============================================================================

export interface PlanCompactionInput {
  readonly action: 'compact_after_turn' | 'delay';
  readonly delaySeconds?: number;
  readonly tpSlVerified?: boolean;
  readonly allowUnprotected?: boolean;
  readonly reason?: string;
}

export interface PlanCompactionResult {
  readonly accepted: boolean;
  readonly phase: CompactionState['phase'];
  readonly message: string;
  readonly unprotectedPositions: readonly {
    readonly instId: string;
    readonly posSide: string;
    readonly pos: number;
    readonly tpSlStatus: string;
  }[];
}

const MIN_DELAY_SEC = 60;
const MAX_DELAY_SEC = 7200;

export class CompactionCoordinator {
  private delayTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly nowFn: () => number;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: AutopilotStore,
    private readonly mirror: OkxStateMirror,
    private readonly dispatcher: EventDispatcher,
    options: { readonly nowFn?: () => number } = {},
  ) {
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private tokenMeter(agent?: DshAgent): TokenMeterService | undefined {
    return (
      agent?.ctx?.tokenMeter ??
      agent?.ctx?.get<TokenMeterService>('tokenMeter') ??
      this.ctx.tokenMeter ??
      this.ctx.get<TokenMeterService>('tokenMeter')
    );
  }

  private compaction(agent?: DshAgent): CompactionService | undefined {
    return (
      agent?.ctx?.compaction ??
      agent?.ctx?.get<CompactionService>('compaction') ??
      this.ctx.compaction ??
      this.ctx.get<CompactionService>('compaction')
    );
  }

  start(): void {
    // Restore pending delay timer after Host restart if needed
    const state = this.store.getCompactionState();
    if (state.phase === 'delayed' && state.delayedUntilMs !== null) {
      const remaining = Math.max(500, state.delayedUntilMs - this.nowFn());
      this.armDelayTimer(remaining);
    }
  }

  stop(): void {
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
  }

  isCompacting(): boolean {
    return this.store.getCompactionState().phase === 'compacting';
  }

  /**
   * Invoked whenever the master trading agent transitions to `idle`.
   * 1. If `pending_idle_compact` was agreed by the agent, runs `compactNow` immediately.
   * 2. Otherwise checks context pressure against warn/critical thresholds.
   */
  async onMasterIdle(agent: DshAgent): Promise<void> {
    const state = this.store.getCompactionState();
    if (state.phase === 'compacting') return;

    if (state.phase === 'pending_idle_compact') {
      await this.executeCompactNow(agent);
      return;
    }

    await this.evaluateContextPressure(agent);
  }

  async evaluateContextPressure(agent: DshAgent): Promise<void> {
    const meter = this.tokenMeter(agent);
    const session = agent.session;
    if (!meter || !session) return;

    const projection = meter.contextPressure(session);
    const pressureTokens = projection.pressureTokens ?? null;
    const contextWindow = projection.contextWindow ?? null;
    const ratio =
      pressureTokens !== null && contextWindow !== null && contextWindow > 0
        ? pressureTokens / contextWindow
        : null;

    const config = this.store.getConfig();
    const current = this.store.getCompactionState();

    await this.store.updateCompactionState({
      pressureTokens,
      contextWindow,
      pressureRatio: ratio,
      warnThreshold: config.compactionWarnRatio,
      criticalThreshold: config.compactionCriticalRatio,
    });

    if (ratio === null) return;

    // 1. First time crossing warn threshold -> negotiate with master agent
    if (current.phase === 'normal' && ratio >= config.compactionWarnRatio) {
      await this.store.updateCompactionState({ phase: 'awaiting_decision', lastError: null });
      const promptText = this.buildNegotiationPrompt(ratio, pressureTokens!, contextWindow!, false);
      await this.dispatcher.dispatchDirect({
        kind: 'compaction_prompted',
        title: `上下文达到压缩阈值 (${(ratio * 100).toFixed(1)}%)，请求主 Agent 决策`,
        detail: `${pressureTokens} / ${contextWindow} tokens (阈值 ${(config.compactionWarnRatio * 100).toFixed(0)}%)`,
        priority: 'normal',
        promptText,
        allowWhenPaused: true,
      });
      return;
    }

    // 2. While delayed, if pressure hits critical threshold -> escalate pre-compact check early
    if (current.phase === 'delayed' && ratio >= config.compactionCriticalRatio) {
      if (this.delayTimer) {
        clearTimeout(this.delayTimer);
        this.delayTimer = null;
      }
      await this.triggerPreCompactCheck('上下文逼近高危红线，提前进入压缩前安全核查');
    }
  }

  /**
   * Called by the master agent via `autopilot_plan_compaction`.
   */
  async planByAgent(input: PlanCompactionInput): Promise<PlanCompactionResult> {
    const unprotected = this.mirror.getUnprotectedPositions().map((p) => ({
      instId: p.instId,
      posSide: p.posSide,
      pos: p.pos,
      tpSlStatus: p.tpSlStatus,
    }));

    if (input.action === 'delay') {
      const requested = Math.round(input.delaySeconds ?? 900);
      const clampedDelay = Math.max(MIN_DELAY_SEC, Math.min(MAX_DELAY_SEC, requested));
      const untilMs = this.nowFn() + clampedDelay * 1000;
      const reason = input.reason?.trim() || 'Agent requested delayed compaction';
      const prev = this.store.getCompactionState();

      await this.store.updateCompactionState({
        phase: 'delayed',
        delayedUntilMs: untilMs,
        delayReason: reason,
        delayCount: prev.delayCount + 1,
        lastError: null,
      });
      this.armDelayTimer(clampedDelay * 1000);

      await this.dispatcher.recordTimeline({
        kind: 'compaction_delayed',
        severity: 'info',
        title: `主 Agent 选择延迟 ${clampedDelay}s 后压缩`,
        detail: `理由: ${reason} | 计划核查时间: ${new Date(untilMs).toISOString()}`,
        deliveryMode: 'none',
      });

      return {
        accepted: true,
        phase: 'delayed',
        message: `已安排在 ${clampedDelay} 秒后触发压缩前止盈止损检查（届时会先唤醒你核对挂单委托，确认后再执行压缩）。`,
        unprotectedPositions: unprotected,
      };
    }

    // action === 'compact_after_turn'
    // Soft verification against live read-only mirror (no hard lock; agent can override with allowUnprotected=true)
    if (!input.tpSlVerified) {
      return {
        accepted: false,
        phase: this.store.getCompactionState().phase,
        message:
          '压缩前必须先核查当前所有持仓的止盈止损挂单委托并更新交易日志，核查完成后请携带 tpSlVerified=true 再次调用 autopilot_plan_compaction。',
        unprotectedPositions: unprotected,
      };
    }

    if (unprotected.length > 0 && !input.allowUnprotected) {
      const summary = unprotected
        .map((p) => `${p.instId}(${p.posSide} pos=${p.pos}, status=${p.tpSlStatus})`)
        .join(', ');
      return {
        accepted: false,
        phase: this.store.getCompactionState().phase,
        message:
          `只读镜像检测到以下持仓尚无足额交易所端止损算法单：${summary}。请先调用 OKX MCP 补挂止盈止损委托；若确属策略有意保留裸仓，请传 allowUnprotected=true 再次确认压缩。`,
        unprotectedPositions: unprotected,
      };
    }

    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }

    await this.store.updateCompactionState({
      phase: 'pending_idle_compact',
      delayedUntilMs: null,
      lastError: null,
    });

    await this.dispatcher.recordTimeline({
      kind: 'compaction_precheck',
      severity: 'info',
      title: '压缩前止盈止损核查已通过，等待本轮结束立即压缩',
      detail:
        unprotected.length === 0
          ? '所有持仓均已有交易所端止损保护（或当前空仓）。'
          : `主 Agent 已显式放行 ${unprotected.length} 个未完全保护持仓。`,
      deliveryMode: 'none',
    });

    return {
      accepted: true,
      phase: 'pending_idle_compact',
      message:
        '已登记压缩计划：本轮回复结束进入空闲态后将立即执行上下文压缩。请现在简洁收尾本轮回复。',
      unprotectedPositions: unprotected,
    };
  }

  async triggerPreCompactCheck(triggerReason: string): Promise<void> {
    const state = this.store.getCompactionState();
    const ratio = state.pressureRatio ?? state.warnThreshold;
    await this.store.updateCompactionState({
      phase: 'pre_compact_check',
      delayedUntilMs: null,
    });

    const promptText = this.buildNegotiationPrompt(
      ratio,
      state.pressureTokens ?? 0,
      state.contextWindow ?? 0,
      true,
      triggerReason,
    );

    await this.dispatcher.dispatchDirect({
      kind: 'compaction_precheck',
      title: '压缩时间已到：发起压缩前止盈止损防线核查',
      detail: triggerReason,
      priority: 'urgent',
      promptText,
      allowWhenPaused: true,
    });
  }

  private async executeCompactNow(agent: DshAgent): Promise<void> {
    const compactionSvc = this.compaction(agent);
    if (!compactionSvc || !agent.session) {
      await this.store.updateCompactionState({
        phase: 'normal',
        lastError: 'DSH compaction service unavailable',
      });
      return;
    }

    await this.store.updateCompactionState({ phase: 'compacting', lastError: null });

    const compactCtx: CompactionAgentContext = {
      session: agent.session,
      options: {
        provider: agent.options?.provider,
        model: agent.options?.model,
      },
      runMaintenance:
        agent.runMaintenance?.bind(agent) ??
        (async (task) => task(new AbortController().signal)),
    };

    try {
      const result = await compactionSvc.compactNow(compactCtx, new AbortController().signal);
      const nowMs = this.nowFn();
      await this.store.updateCompactionState({
        phase: 'normal',
        delayedUntilMs: null,
        delayReason: null,
        delayCount: 0,
        lastCompactedAtMs: nowMs,
        lastError: null,
      });

      await this.dispatcher.recordTimeline({
        kind: 'compaction_completed',
        severity: 'info',
        title: '主交易 Session 上下文压缩完成',
        detail: result
          ? `compactionId=${result.compactionId}, 释放估算 tokens=${result.shadowedTokenCount}`
          : '当前无更多可压缩历史范围',
        deliveryMode: 'none',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.store.updateCompactionState({
        phase: 'normal',
        lastError: msg,
      });
      await this.dispatcher.recordTimeline({
        kind: 'compaction_error',
        severity: 'error',
        title: '上下文压缩执行失败',
        detail: msg,
        deliveryMode: 'none',
      });
    }
  }

  private armDelayTimer(delayMs: number): void {
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
    }
    this.delayTimer = setTimeout(() => {
      this.delayTimer = null;
      void this.triggerPreCompactCheck('预设延迟压缩倒计时已到');
    }, delayMs);
  }

  private buildNegotiationPrompt(
    ratio: number,
    tokens: number,
    windowSize: number,
    isPreCompactCheck: boolean,
    reason?: string,
  ): string {
    const snap = this.mirror.getSnapshot();
    const unprotected = this.mirror.getUnprotectedPositions();
    const pct = (ratio * 100).toFixed(1);

    const lines: string[] = [
      isPreCompactCheck
        ? `[OKX Autopilot 压缩前安全核查 | 上下文占用 ${pct}%]`
        : `[OKX Autopilot 上下文压缩协商 | 当前占用 ${pct}% (${tokens}/${windowSize} tokens)]`,
    ];

    if (reason) {
      lines.push(`触发原因: ${reason}`);
    }

    lines.push(
      `当前只读镜像: 持仓 ${snap.positions.length} 个 | 活跃算法单(TP/SL/OCO/Trigger) ${snap.algoOrders.length} 笔 | 未完全保护持仓 ${unprotected.length} 个`,
    );

    if (unprotected.length > 0) {
      lines.push(
        `⚠️ 未检测到足额交易所止损单的持仓: ${unprotected.map((p) => `${p.instId}(${p.posSide} pos=${p.pos})`).join(', ')}`,
      );
    }

    if (isPreCompactCheck) {
      lines.push(
        '',
        '即将开始上下文压缩，请务必先完成以下检查：',
        '1. 调用 OKX MCP 核对当前全部持仓的止盈止损挂单委托是否齐全有效，若有缺漏先补挂；',
        '2. 将当前核心持仓逻辑、关键价位与挂单台账精炼记录到工作区 trading-journal.md；',
        '3. 确认无误后调用 autopilot_plan_compaction({ action: "compact_after_turn", tpSlVerified: true })，本轮结束后将立即压缩。',
        '（若此时恰逢极端突发变盘，你也可以再次选择 delay 短暂延后。）',
      );
    } else {
      lines.push(
        '',
        '请你决定压缩时机：',
        '- 选项 A【立即准备压缩】：先调用 OKX MCP 检查所有持仓的止盈止损挂单委托，将核心策略逻辑写入 trading-journal.md，然后调用 autopilot_plan_compaction({ action: "compact_after_turn", tpSlVerified: true })；',
        '- 选项 B【延迟一段时间后压缩】：若当前正在紧盯关键变盘窗口需要保留短期完整记忆，请调用 autopilot_plan_compaction({ action: "delay", delaySeconds: 600~3600, reason: "..." })，到期前插件会再次唤醒你检查止盈止损挂单后再压缩。',
      );
    }

    return lines.join('\n');
  }
}
