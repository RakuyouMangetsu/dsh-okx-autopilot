import { randomUUID } from 'node:crypto';
import type {
  AgentStatus,
  HostContext,
  SessionControllerService,
  SessionId,
} from '../../shared/dsh-contracts.js';
import type { TimelineEntry, TimelineEntryKind, WatchPriority } from '../../shared/types.js';
import type { AutopilotStore } from '../store.js';

// ============================================================================
// Status-Aware Event Dispatcher with Anti-Storm Coalescing
// - Idle / Cold master agent -> wakes/resumes session into a new turn
// - Running master agent:
//     * urgent -> mode: 'steer' (asynchronously injected before next step)
//     * normal -> mode: 'queue' (asynchronously queued for after current turn)
// ============================================================================

export interface TriggeredWatchEvent {
  readonly watchId: string;
  readonly category: string;
  readonly priority: WatchPriority;
  readonly summary: string;
  readonly note: string;
  readonly snapshotText: string;
  readonly triggeredAtMs: number;
}

export interface DirectDispatchRequest {
  readonly kind: TimelineEntryKind;
  readonly title: string;
  readonly detail: string;
  readonly priority: WatchPriority;
  readonly promptText: string;
  readonly allowWhenPaused?: boolean;
}

export interface DispatchOutcome {
  readonly delivered: boolean;
  readonly mode: 'wakeup' | 'steer' | 'queue' | 'skipped';
  readonly reason?: string;
}

export interface MasterStatusProvider {
  getMasterSessionId(): SessionId | null;
  getMasterStatus(): 'unbound' | 'cold' | 'idle' | 'running';
}

export class EventDispatcher {
  private pendingWatchEvents: TriggeredWatchEvent[] = [];
  private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly nowFn: () => number;

  constructor(
    private readonly ctx: HostContext,
    private readonly store: AutopilotStore,
    private readonly statusProvider: MasterStatusProvider,
    options: { readonly nowFn?: () => number } = {},
  ) {
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private sessionController(): SessionControllerService | undefined {
    return (
      this.ctx.sessionController ??
      this.ctx.get<SessionControllerService>('sessionController')
    );
  }

  /**
   * Queue a watch alert into the short coalescing window to prevent inbox
   * flooding during volatile wicks / cascade fills.
   */
  enqueueWatchEvent(event: TriggeredWatchEvent): void {
    const config = this.store.getConfig();
    if (!config.enabled || config.paused) {
      void this.recordTimeline({
        kind: 'watch_triggered',
        severity: 'info',
        title: `哨兵触发已忽略（自动唤醒已暂停）`,
        detail: `${event.summary} | 备忘: ${event.note}`,
        deliveryMode: 'skipped',
      });
      return;
    }

    this.pendingWatchEvents.push(event);
    if (!this.coalesceTimer) {
      this.coalesceTimer = setTimeout(() => {
        this.coalesceTimer = null;
        void this.flushWatchEvents();
      }, config.coalesceWindowMs);
    }
  }

  /**
   * Immediately flush buffered watch events (also useful in tests).
   */
  async flushWatchEvents(): Promise<DispatchOutcome> {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    if (this.pendingWatchEvents.length === 0) {
      return { delivered: false, mode: 'skipped', reason: 'empty batch' };
    }

    const batch = this.pendingWatchEvents.splice(0, this.pendingWatchEvents.length);
    const hasUrgent = batch.some((e) => e.priority === 'urgent');
    const priority: WatchPriority = hasUrgent ? 'urgent' : 'normal';
    const promptText = formatCoalescedWatchPrompt(batch, this.nowFn());

    const title =
      batch.length === 1
        ? `哨兵触发: ${batch[0]!.summary}`
        : `聚合触发 ${batch.length} 条哨兵事件 (${hasUrgent ? '含紧急' : '常规'})`;
    const detail = batch.map((e) => `[${e.priority.toUpperCase()}] ${e.summary}`).join(' ; ');

    return this.dispatchDirect({
      kind: 'watch_triggered',
      title,
      detail,
      priority,
      promptText,
    });
  }

  /**
   * Deliver a prompt directly to the master trading session based on its
   * real-time running state.
   */
  async dispatchDirect(req: DirectDispatchRequest): Promise<DispatchOutcome> {
    const config = this.store.getConfig();
    const sessionId = this.statusProvider.getMasterSessionId();

    if (!sessionId) {
      await this.recordTimeline({
        kind: req.kind,
        severity: 'warn',
        title: `${req.title}（未绑定主交易 Session）`,
        detail: req.detail,
        deliveryMode: 'skipped',
      });
      return { delivered: false, mode: 'skipped', reason: 'master session unbound' };
    }

    if ((!config.enabled || config.paused) && !req.allowWhenPaused) {
      await this.recordTimeline({
        kind: req.kind,
        severity: 'info',
        title: `${req.title}（自动唤醒已暂停）`,
        detail: req.detail,
        deliveryMode: 'skipped',
      });
      return { delivered: false, mode: 'skipped', reason: 'autopilot paused' };
    }

    const controller = this.sessionController();
    if (!controller) {
      await this.recordTimeline({
        kind: req.kind,
        severity: 'error',
        title: `${req.title}（投递失败：缺少 sessionController）`,
        detail: req.detail,
        deliveryMode: 'skipped',
      });
      return { delivered: false, mode: 'skipped', reason: 'sessionController unavailable' };
    }

    const liveState = await this.resolveEffectiveRunningState(sessionId, controller);
    let deliveryMode: 'wakeup' | 'steer' | 'queue';
    let promptMode: 'steer' | 'queue';

    if (liveState === 'running') {
      if (req.priority === 'urgent') {
        deliveryMode = 'steer';
        promptMode = 'steer';
      } else {
        deliveryMode = 'queue';
        promptMode = 'queue';
      }
    } else {
      // idle or cold -> wake up / resume session with queue mode
      deliveryMode = 'wakeup';
      promptMode = 'queue';
    }

    try {
      await controller.prompt(
        {
          requestId: `autopilot-${randomUUID()}`,
          sessionId,
          mode: promptMode,
          content: [{ type: 'text', text: req.promptText }],
        },
        new AbortController().signal,
      );

      const timelineKind: TimelineEntryKind =
        req.kind === 'watch_triggered'
          ? deliveryMode === 'steer'
            ? 'dispatch_steer'
            : deliveryMode === 'queue'
              ? 'dispatch_queue'
              : 'dispatch_wakeup'
          : req.kind;

      await this.recordTimeline({
        kind: timelineKind,
        severity: req.priority === 'urgent' ? 'urgent' : 'info',
        title: req.title,
        detail: req.detail,
        deliveryMode,
      });

      return { delivered: true, mode: deliveryMode };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.recordTimeline({
        kind: req.kind,
        severity: 'error',
        title: `${req.title}（投递异常）`,
        detail: `${req.detail} | error: ${msg}`,
        deliveryMode: 'skipped',
      });
      return { delivered: false, mode: 'skipped', reason: msg };
    }
  }

  private async resolveEffectiveRunningState(
    sessionId: SessionId,
    controller: SessionControllerService,
  ): Promise<AgentStatus | 'cold'> {
    const cached = this.statusProvider.getMasterStatus();
    if (cached === 'running' || cached === 'idle') {
      return cached;
    }
    try {
      const s = await controller.state({ sessionId }, new AbortController().signal);
      if (s.running) return 'running';
      return s.active ? 'idle' : 'cold';
    } catch {
      return 'cold';
    }
  }

  async recordTimeline(input: Omit<TimelineEntry, 'id' | 'timestampMs'>): Promise<TimelineEntry> {
    return this.store.appendTimeline({
      id: `${this.nowFn()}-${randomUUID().slice(0, 8)}`,
      timestampMs: this.nowFn(),
      ...input,
    });
  }

  dispose(): void {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.pendingWatchEvents = [];
  }
}

function formatCoalescedWatchPrompt(events: readonly TriggeredWatchEvent[], nowMs: number): string {
  const iso = new Date(nowMs).toISOString();
  const urgent = events.some((e) => e.priority === 'urgent');
  const header = urgent
    ? `[OKX Autopilot 紧急事务提醒 | ${iso}]`
    : `[OKX Autopilot 常规事务提醒 | ${iso}]`;

  const lines: string[] = [header, `共触发 ${events.length} 条预设哨兵条件：`];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    lines.push(
      `${i + 1}. [${ev.priority.toUpperCase()}][${ev.category}] ${ev.summary} (watchId=${ev.watchId})`,
      `   - 实时快照: ${ev.snapshotText}`,
      `   - 预设处置备忘: ${ev.note}`,
    );
  }
  lines.push(
    '',
    '请结合当前实盘状态（必要时调用 OKX MCP 核查最新持仓与挂单委托）立即评估：',
    '1. 若为挂单成交或止损触发，请第一时间核对剩余仓位是否已具备交易所端止盈止损保护；',
    '2. 若正在执行其他计划且收到紧急插队提醒，请重新校验原计划是否仍然有效；',
    '3. 处理完毕准备休眠前，记得清理过期哨兵并按需调整巡检间隔。',
  );
  return lines.join('\n');
}
