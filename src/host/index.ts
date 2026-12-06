import type { HostContext } from '../shared/dsh-contracts.js';
import type { SafeStopResult } from '../shared/protocol.js';
import type { AutopilotDashboardState } from '../shared/types.js';
import { registerAutopilotCommands } from './agent/commands.js';
import { buildLiveAutopilotContext, loadBuiltInMasterPrompt } from './agent/prompts.js';
import { MasterSessionGuard } from './agent/session-guard.js';
import { registerMasterAutopilotTools } from './agent/tools.js';
import { CompactionCoordinator } from './engine/compaction.js';
import { EventDispatcher } from './engine/dispatcher.js';
import { AdaptiveHeartbeat } from './engine/heartbeat.js';
import { ConditionWatcher } from './engine/watcher.js';
import { OkxCredentialManager } from './okx/auth.js';
import { OkxRestSynchronizer, type FetchLike } from './okx/rest-sync.js';
import { OkxStateMirror } from './okx/state-mirror.js';
import { OkxWsManager, type WebSocketFactory } from './okx/ws-client.js';
import { AutopilotRemoteServer } from './remote.js';
import { AutopilotStore } from './store.js';

// ============================================================================
// DeepSeek Harness Cordis Host Plugin Entry: `dsh-okx-autopilot`
// ============================================================================

export const name = 'okx-autopilot';

export const inject = [
  'agents',
  'sessionController',
  'connection',
  'systemPrompt',
  'tools',
  'commands',
] as const;

export interface AutopilotRuntimeOptions {
  readonly wsFactory?: WebSocketFactory;
  readonly fetchImpl?: FetchLike;
  readonly nowFn?: () => number;
  readonly autoConnectWs?: boolean;
  /** Explicit persistence file path; pass null for pure in-memory unit tests. */
  readonly persistFilePath?: string | null;
  /** Wake up the bound master session immediately on plugin startup (default true). */
  readonly wakeupOnStartup?: boolean;
  /** Delay before startup wakeup so initial WS/REST snapshot can settle (default 1500ms). */
  readonly startupWakeupDelayMs?: number;
}

export class AutopilotRuntime {
  readonly store: AutopilotStore;
  readonly credentials: OkxCredentialManager;
  readonly mirror: OkxStateMirror;
  readonly restSync: OkxRestSynchronizer;
  readonly ws: OkxWsManager;
  readonly guard: MasterSessionGuard;
  readonly dispatcher: EventDispatcher;
  readonly watcher: ConditionWatcher;
  readonly heartbeat: AdaptiveHeartbeat;
  readonly compaction: CompactionCoordinator;
  readonly remote: AutopilotRemoteServer;

  private readonly nowFn: () => number;
  private readonly autoConnectWs: boolean;
  private readonly wakeupOnStartup: boolean;
  private readonly startupWakeupDelayMs: number;
  private startupWakeupTimer: ReturnType<typeof setTimeout> | null = null;
  private disposers: Array<() => void> = [];

  constructor(
    private readonly ctx: HostContext,
    options: AutopilotRuntimeOptions = {},
  ) {
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.autoConnectWs = options.autoConnectWs ?? true;
    this.wakeupOnStartup = options.wakeupOnStartup ?? true;
    this.startupWakeupDelayMs = options.startupWakeupDelayMs ?? 1500;

    this.store = new AutopilotStore({ persistFilePath: options.persistFilePath });
    this.credentials = new OkxCredentialManager(ctx, {
      getFilePath: () => this.store.getConfig().credentialsFilePath,
    });
    this.mirror = new OkxStateMirror();
    this.restSync = new OkxRestSynchronizer(this.credentials, this.mirror, {
      fetchImpl: options.fetchImpl,
      nowFn: this.nowFn,
    });

    this.guard = new MasterSessionGuard(ctx, this.store, {
      getLiveContextCard: () =>
        buildLiveAutopilotContext({
          okx: this.mirror.getSnapshot(),
          heartbeat: this.heartbeat.getStatus(),
          compaction: this.store.getCompactionState(),
          watches: this.store.listWatches(),
          nowMs: this.nowFn(),
        }),
      onMasterStatusChanged: () => {
        this.remote.scheduleBroadcast();
      },
      onMasterActivity: () => {
        this.heartbeat.onMasterActivity();
      },
      onMasterBecameIdle: async (agent) => {
        this.heartbeat.onMasterTurnCompleted();
        await this.compaction.onMasterIdle(agent);
      },
      onMasterArchived: async () => {
        await this.setPaused(true, '主交易 Session 已归档/停止，自动暂停唤醒调度');
      },
    });

    this.dispatcher = new EventDispatcher(ctx, this.store, this.guard, {
      nowFn: this.nowFn,
    });

    this.compaction = new CompactionCoordinator(ctx, this.store, this.mirror, this.dispatcher, {
      nowFn: this.nowFn,
    });

    this.heartbeat = new AdaptiveHeartbeat(this.store, this.mirror, this.dispatcher, this.guard, {
      nowFn: this.nowFn,
      isCompactingFn: () => this.compaction.isCompacting(),
      onStatusChange: () => this.remote.scheduleBroadcast(),
    });

    this.watcher = new ConditionWatcher(this.store, this.mirror, this.dispatcher, {
      nowFn: this.nowFn,
      onInstrumentsChanged: () => this.syncPublicSubscriptions(),
    });

    this.ws = new OkxWsManager(this.credentials, this.mirror, this.restSync, {
      wsFactory: options.wsFactory,
      nowFn: this.nowFn,
      onStatusChange: (status) => {
        void this.dispatcher.recordTimeline({
          kind: 'ws_status',
          severity: status.state === 'error' ? 'warn' : 'info',
          title: `OKX ${status.channel.toUpperCase()} WS 状态变更: ${status.state}`,
          detail: status.lastError ?? '通道连接正常',
          deliveryMode: 'none',
        });
      },
    });

    this.remote = new AutopilotRemoteServer({
      ctx,
      store: this.store,
      credentials: this.credentials,
      restSync: this.restSync,
      guard: this.guard,
      heartbeat: this.heartbeat,
      watcher: this.watcher,
      getDashboardState: () => this.getDashboardState(),
      onConfigUpdated: () => this.handleConfigUpdated(),
      onCredentialsUpdated: () => this.handleCredentialsUpdated(),
      onPauseChanged: (paused) => this.setPaused(paused),
      onSafeStop: () => this.safeStop(),
    });
  }

  async start(): Promise<void> {
    await this.store.open(this.ctx);

    this.disposers.push(
      this.store.onChange(() => this.remote.scheduleBroadcast()),
      this.mirror.onChange(() => {
        this.syncPublicSubscriptions();
        this.remote.scheduleBroadcast();
      }),
    );

    this.guard.start();
    this.watcher.start();
    this.compaction.start();
    this.heartbeat.start();
    this.remote.start();

    this.disposers.push(
      registerMasterAutopilotTools(this.ctx, {
        guard: this.guard,
        heartbeat: this.heartbeat,
        watcher: this.watcher,
        compaction: this.compaction,
      }),
      registerAutopilotCommands(this.ctx, {
        store: this.store,
        mirror: this.mirror,
        guard: this.guard,
        heartbeat: this.heartbeat,
        onPauseChanged: (paused) => this.setPaused(paused),
        onSafeStop: () => this.safeStop(),
      }),
    );

    const cfg = this.store.getConfig();
    this.mirror.setEnvironment(cfg.environment);
    const creds = await this.credentials.resolve();
    this.mirror.setCredentialsConfigured(creds !== null);

    if (this.autoConnectWs) {
      await this.ws.start(cfg.environment, this.collectAllInstruments());
    }

    // Trigger an immediate startup wakeup if master session is bound and not paused
    if (this.wakeupOnStartup && cfg.enabled && !cfg.paused && cfg.masterSessionId) {
      if (this.startupWakeupDelayMs <= 0) {
        void this.heartbeat.triggerStartupWakeup();
      } else {
        this.startupWakeupTimer = setTimeout(() => {
          this.startupWakeupTimer = null;
          void this.heartbeat.triggerStartupWakeup();
        }, this.startupWakeupDelayMs);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.startupWakeupTimer) {
      clearTimeout(this.startupWakeupTimer);
      this.startupWakeupTimer = null;
    }
    this.ws.stop();
    this.heartbeat.stop();
    this.compaction.stop();
    this.watcher.stop();
    this.dispatcher.dispose();
    this.guard.stop();
    this.remote.stop();

    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch {
        // Ignore disposer errors
      }
    }
    this.disposers = [];
    await this.store.close();
  }

  async setPaused(paused: boolean, reason?: string): Promise<void> {
    await this.store.updateConfig({ paused });
    this.heartbeat.reschedule();
    await this.dispatcher.recordTimeline({
      kind: 'system',
      severity: paused ? 'warn' : 'info',
      title: paused ? '自动唤醒已暂停' : '自动唤醒已恢复',
      detail: reason ?? (paused ? '由用户暂停自动唤醒与事件触发投递' : '由用户恢复自动唤醒与事件触发投递'),
      deliveryMode: 'none',
    });
  }

  /**
   * Safe Stop:
   * 1. Pause automatic wakeup/heartbeat;
   * 2. Clear all registered event triggers;
   * 3. Send an urgent instruction to the master agent to cancel pending
   *    entry/opening orders while keeping all TP/SL orders and NOT closing positions.
   */
  async safeStop(): Promise<SafeStopResult> {
    await this.store.updateConfig({ paused: true });
    this.heartbeat.reschedule();
    const clearedWatchesCount = await this.watcher.clearAllWatches();

    const iso = new Date(this.nowFn()).toISOString();
    const promptText = [
      `[OKX Autopilot 停止指令 | ${iso}]`,
      `用户已点击停止：已暂停自动巡检唤醒，并已清空全部 ${clearedWatchesCount} 条事件触发规则。`,
      '请立即执行：',
      '- 撤销所有尚未成交的建仓/开仓挂单委托（包括普通限价开仓单与计划开仓条件单）；',
      '- 保留所有针对现有持仓的止盈止损委托（TP/SL / OCO / 移动止损 / 只减仓止盈单），不要平仓；',
      '- 完成后直接简短确认即可，无需新建事件触发条件或调整巡检计划。',
    ].join('\n');

    const outcome = await this.dispatcher.dispatchDirect({
      kind: 'system',
      title: `人工触发停止（已清空 ${clearedWatchesCount} 条事件触发）`,
      detail: '已暂停自动唤醒，并向主 Agent 发送撤销建仓委托、保留止盈止损且不平仓指令',
      priority: 'urgent',
      promptText,
      allowWhenPaused: true,
    });

    const message = outcome.delivered
      ? `已停止自动唤醒、清空 ${clearedWatchesCount} 条事件触发，并通知主 Agent 撤销建仓委托（保留止盈止损、不平仓，投递: ${outcome.mode}）。`
      : `已暂停自动唤醒并清空 ${clearedWatchesCount} 条事件触发，但未能通知主 Agent（${outcome.reason ?? '未绑定主会话'}）。`;

    return {
      paused: true,
      clearedWatchesCount,
      delivered: outcome.delivered,
      mode: outcome.mode,
      message,
    };
  }

  async getDashboardState(): Promise<AutopilotDashboardState> {
    const config = this.store.getConfig();
    const credDesc = await this.credentials.describe();
    return {
      config,
      credentials: credDesc,
      masterAgent: this.guard.getMasterAgentStatusView(),
      heartbeat: this.heartbeat.getStatus(),
      compaction: this.store.getCompactionState(),
      okx: this.mirror.getSnapshot(),
      watches: this.store.listWatches(),
      timeline: this.store.listTimeline(120),
      builtInPromptPreview: loadBuiltInMasterPrompt(),
      serverTimeMs: this.nowFn(),
    };
  }

  private collectAllInstruments(): string[] {
    const set = new Set<string>();
    for (const id of this.store.getConfig().watchedInstruments) set.add(id);
    for (const id of this.watcher.getWatchedInstruments()) set.add(id);
    for (const id of this.mirror.getReferencedInstruments()) set.add(id);
    return Array.from(set);
  }

  private syncPublicSubscriptions(): void {
    this.ws.updateInstruments(this.collectAllInstruments());
  }

  private async handleConfigUpdated(): Promise<void> {
    const cfg = this.store.getConfig();
    const prevEnv = this.mirror.getSnapshot().environment;

    // Immediately propagate updated prompts, heartbeat cadence, thresholds & subscriptions
    // to any already-bound live master session.
    this.guard.refreshMasterSessionBindings();
    this.heartbeat.reschedule();
    const creds = await this.credentials.resolve();
    this.mirror.setCredentialsConfigured(creds !== null);

    if (prevEnv !== cfg.environment && this.autoConnectWs) {
      await this.ws.restart(cfg.environment, this.collectAllInstruments());
    } else {
      this.syncPublicSubscriptions();
    }
    this.remote.scheduleBroadcast();
  }

  private async handleCredentialsUpdated(): Promise<void> {
    const cfg = this.store.getConfig();
    if (this.autoConnectWs) {
      await this.ws.restart(cfg.environment, this.collectAllInstruments());
    } else {
      const creds = await this.credentials.resolve();
      this.mirror.setCredentialsConfigured(creds !== null);
    }
  }
}

export function createAutopilotRuntime(
  ctx: HostContext,
  options?: AutopilotRuntimeOptions,
): AutopilotRuntime {
  return new AutopilotRuntime(ctx, options);
}

/**
 * Cordis plugin activation hook for DeepSeek Harness.
 * Registers Fetch routes and hooks deterministically during async apply,
 * and binds teardown synchronously via `ctx.effect`.
 */
export async function apply(ctx: HostContext): Promise<void> {
  const runtime = createAutopilotRuntime(ctx);
  ctx.effect(() => () => runtime.stop(), 'okx-autopilot-runtime');
  await runtime.start();
}

export default {
  name,
  inject,
  apply,
};
