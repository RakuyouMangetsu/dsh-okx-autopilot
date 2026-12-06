import {
  getService,
  type AgentsService,
  type AgentStatus,
  type DshAgent,
  type HostContext,
  type SessionId,
  type SystemPromptService,
  type ToolsService,
} from '../../shared/dsh-contracts.js';
import type { MasterAgentStatus } from '../../shared/types.js';
import type { MasterStatusProvider } from '../engine/dispatcher.js';
import type { AutopilotStore } from '../store.js';
import { buildFullMasterPrompt, SUBAGENT_READONLY_PROMPT } from './prompts.js';

// ============================================================================
// Global Singleton Master Session Guard & Subagent Write-Tool Isolation
// - Binds exactly one master trading session globally
// - Physically restricts all OKX write/order tools and autopilot mutation tools
//   on any subagent spawned under the master trading session tree
// - Never places hard tool restrictions on the master agent itself (pure prompt)
// ============================================================================

export const AUTOPILOT_TOOL_NAMES = [
  'autopilot_set_interval',
  'autopilot_watch_add',
  'autopilot_watch_update',
  'autopilot_watch_remove',
  'autopilot_watch_list',
  'autopilot_plan_compaction',
] as const;

const OKX_WRITE_ACTION_PATTERNS: readonly RegExp[] = [
  /(?:^|__)(?:spot|swap|futures|option|event)_(?:place|amend|cancel|batch|close|set)_/i,
  /(?:^|__)account_(?:transfer|set_)/i,
  /(?:^|__)(?:grid|dca|smart_portfolio)_(?:create|amend|edit|add|reduce|update|stop|close|instant|manual)_/i,
  /(?:^|__)(?:earn|onchain_earn)_(?:savings_purchase|savings_redeem|fixed_purchase|fixed_redeem|auto_set|set_|purchase|redeem|cancel)/i,
  /(?:^|__)dcd_(?:subscribe|redeem)/i,
];

/**
 * Determine whether a tool name represents a real-money OKX write/execution
 * operation or an autopilot scheduler mutation that must be denied to subagents.
 */
export function isRestrictedSubagentTool(toolName: string): boolean {
  if ((AUTOPILOT_TOOL_NAMES as readonly string[]).includes(toolName)) {
    return true;
  }
  return OKX_WRITE_ACTION_PATTERNS.some((re) => re.test(toolName));
}

export interface SessionGuardCallbacks {
  readonly getLiveContextCard: () => string;
  readonly onMasterStatusChanged?: (status: MasterAgentStatus) => void;
  readonly onMasterActivity?: () => void;
  readonly onMasterBecameIdle?: (agent: DshAgent) => void | Promise<void>;
  readonly onMasterArchived?: () => void | Promise<void>;
}

export class MasterSessionGuard implements MasterStatusProvider {
  private liveMasterStatus: 'cold' | 'idle' | 'running' = 'cold';
  private activeSubagents = new Map<SessionId, SessionId>(); // childId -> parentId
  private scopedDisposers = new Map<SessionId, Array<() => void>>();
  private globalPromptDisposers: Array<() => void> = [];
  private eventUnsubs: Array<() => void> = [];

  constructor(
    private readonly ctx: HostContext,
    private readonly store: AutopilotStore,
    private readonly callbacks: SessionGuardCallbacks,
  ) {}

  start(): void {
    // Hydrate already-live agents if plugin loaded mid-session
    const existingAgents = getService<AgentsService>(this.ctx, 'agents')?.list() ?? [];
    for (const agent of existingAgents) {
      this.handleAgentCreated(agent);
    }

    this.eventUnsubs.push(
      this.ctx.on('agent/created', (payload: { agent: DshAgent }) => {
        if (payload?.agent) {
          this.handleAgentCreated(payload.agent);
        }
      }),
      this.ctx.on('agent/status', (payload: { agent: DshAgent; status: AgentStatus }) => {
        if (!payload?.agent) return;
        this.handleAgentStatus(payload.agent, payload.status);
      }),
      this.ctx.on('agent/inbox/inserted', (payload: { agent: DshAgent }) => {
        if (payload?.agent && this.isMasterAgent(payload.agent)) {
          this.callbacks.onMasterActivity?.();
        }
      }),
      this.ctx.on('agent/inbox/claimed', (payload: { agent: DshAgent }) => {
        if (payload?.agent && this.isMasterAgent(payload.agent)) {
          this.callbacks.onMasterActivity?.();
        }
      }),
      this.ctx.on('session/event', (session: { id?: SessionId }, event: { type?: string }) => {
        const masterId = this.getMasterSessionId();
        if (!masterId || session?.id !== masterId) return;
        if (event?.type === 'user/message' || event?.type === 'turn/end') {
          this.callbacks.onMasterActivity?.();
        }
      }),
      this.ctx.on('agent/disposed', (payload: { agent: DshAgent }) => {
        if (!payload?.agent) return;
        this.handleAgentDisposed(payload.agent);
      }),
      this.ctx.on('workspace/session-archived', (req: { sessionId?: SessionId; sessionIds?: SessionId[] }) => {
        this.handleSessionArchivedOrStopped(req);
      }),
      this.ctx.on('workspace/session-stop', (req: { sessionId?: SessionId; sessionIds?: SessionId[] }) => {
        this.handleSessionArchivedOrStopped(req);
      }),
    );

    // Also install a global scoped context/section guard for hosts that don't expose agent.ctx
    this.installGlobalPromptHooks();
  }

  stop(): void {
    for (const unsub of this.eventUnsubs) {
      unsub();
    }
    this.eventUnsubs = [];
    this.cleanupGlobalPrompts();
    for (const disposers of this.scopedDisposers.values()) {
      for (const fn of disposers) fn();
    }
    this.scopedDisposers.clear();
    this.activeSubagents.clear();
  }

  /**
   * Re-attach prompt sections/contexts for an already-bound live master session
   * so DSH emits `system-prompt/change` and immediately applies updated config
   * / customUserPrompt to the existing session without needing rebind or restart.
   */
  refreshMasterSessionBindings(): void {
    const masterId = this.getMasterSessionId();
    if (!masterId) return;

    const liveAgent = getService<AgentsService>(this.ctx, 'agents')?.get(masterId);
    if (liveAgent) {
      this.attachToMasterAgent(liveAgent);
    }
    // Also cycle global prompt hooks so runtimes using root systemPrompt receive `system-prompt/change`
    this.installGlobalPromptHooks();
  }

  getMasterSessionId(): SessionId | null {
    return this.store.getConfig().masterSessionId;
  }

  getMasterStatus(): 'unbound' | 'cold' | 'idle' | 'running' {
    const masterId = this.getMasterSessionId();
    if (!masterId) return 'unbound';
    return this.liveMasterStatus;
  }

  getMasterAgentStatusView(): MasterAgentStatus {
    const sessionId = this.getMasterSessionId();
    return {
      sessionId,
      state: this.getMasterStatus(),
      activeSubagentCount: this.activeSubagents.size,
      activeSubagentIds: Array.from(this.activeSubagents.keys()),
    };
  }

  isMasterAgent(agent: DshAgent | undefined): boolean {
    if (!agent) return false;
    const masterId = this.getMasterSessionId();
    return masterId !== null && agent.id === masterId;
  }

  isMasterDescendantSubagent(agent: DshAgent | undefined): boolean {
    if (!agent) return false;
    const masterId = this.getMasterSessionId();
    if (!masterId || agent.id === masterId) return false;
    const header = agent.session?.header;
    if (header?.origin !== 'subagent') return false;

    // Direct child or transitive descendant of masterSessionId
    let parentId = header.parentSession;
    const visited = new Set<string>();
    while (parentId && !visited.has(parentId)) {
      if (parentId === masterId) return true;
      visited.add(parentId);
      const mapped = this.activeSubagents.get(parentId);
      if (mapped) {
        parentId = mapped;
        continue;
      }
      const parentAgent = getService<AgentsService>(this.ctx, 'agents')?.get(parentId);
      parentId = parentAgent?.session?.header?.parentSession;
    }
    return false;
  }

  async bindMasterSession(sessionId: SessionId | null): Promise<void> {
    const prevMaster = this.getMasterSessionId();
    if (prevMaster && prevMaster !== sessionId) {
      this.cleanupScoped(prevMaster);
    }

    await this.store.updateConfig({ masterSessionId: sessionId });
    this.activeSubagents.clear();

    if (!sessionId) {
      this.liveMasterStatus = 'cold';
      this.callbacks.onMasterStatusChanged?.(this.getMasterAgentStatusView());
      return;
    }

    const agentsSvc = getService<AgentsService>(this.ctx, 'agents');
    const liveAgent = agentsSvc?.get(sessionId);
    if (liveAgent) {
      this.liveMasterStatus = 'idle';
      this.attachToMasterAgent(liveAgent);
    } else {
      this.liveMasterStatus = 'cold';
    }

    // Re-emit system-prompt/change on root hooks so already-running or newly-bound
    // existing sessions immediately pick up the charter & live context card on next step
    this.installGlobalPromptHooks();

    // Enforce restrictions on any already-running subagents under the newly bound session
    for (const agent of agentsSvc?.list() ?? []) {
      if (this.isMasterDescendantSubagent(agent)) {
        this.attachToSubagent(agent);
      }
    }

    this.callbacks.onMasterStatusChanged?.(this.getMasterAgentStatusView());
  }

  private handleAgentCreated(agent: DshAgent): void {
    if (this.isMasterAgent(agent)) {
      this.liveMasterStatus = 'idle';
      this.attachToMasterAgent(agent);
      this.callbacks.onMasterStatusChanged?.(this.getMasterAgentStatusView());
      return;
    }

    if (this.isMasterDescendantSubagent(agent)) {
      this.attachToSubagent(agent);
      this.callbacks.onMasterStatusChanged?.(this.getMasterAgentStatusView());
    }
  }

  private handleAgentStatus(agent: DshAgent, status: AgentStatus): void {
    if (!this.isMasterAgent(agent)) return;
    const prev = this.liveMasterStatus;
    this.liveMasterStatus = status;
    this.callbacks.onMasterStatusChanged?.(this.getMasterAgentStatusView());

    if (status === 'running') {
      this.callbacks.onMasterActivity?.();
    } else if (status === 'idle') {
      this.callbacks.onMasterActivity?.();
      if (prev === 'running') {
        void this.callbacks.onMasterBecameIdle?.(agent);
      }
    }
  }

  private handleAgentDisposed(agent: DshAgent): void {
    this.cleanupScoped(agent.id);
    if (this.isMasterAgent(agent)) {
      this.liveMasterStatus = 'cold';
      this.callbacks.onMasterStatusChanged?.(this.getMasterAgentStatusView());
      return;
    }
    if (this.activeSubagents.delete(agent.id)) {
      this.callbacks.onMasterStatusChanged?.(this.getMasterAgentStatusView());
    }
  }

  private handleSessionArchivedOrStopped(req: { sessionId?: SessionId; sessionIds?: SessionId[] }): void {
    const masterId = this.getMasterSessionId();
    if (!masterId) return;
    const ids = new Set<string>();
    if (req.sessionId) ids.add(req.sessionId);
    if (Array.isArray(req.sessionIds)) {
      for (const id of req.sessionIds) ids.add(id);
    }
    if (ids.has(masterId)) {
      void this.callbacks.onMasterArchived?.();
    }
  }

  private attachToMasterAgent(agent: DshAgent): void {
    this.cleanupScoped(agent.id);
    const disposers: Array<() => void> = [];
    const agentPrompt = getService<SystemPromptService>(agent.ctx, 'systemPrompt');
    if (agentPrompt) {
      disposers.push(
        agentPrompt.section({
          name: 'okx-autopilot-master-charter',
          order: 650,
          interpolate: false,
          text: () => buildFullMasterPrompt(this.store.getConfig().customUserPrompt),
        }),
      );
      disposers.push(
        agentPrompt.context({
          name: 'okx-autopilot-live-card',
          order: 650,
          interpolate: false,
          required: true,
          text: () => this.callbacks.getLiveContextCard(),
        }),
      );
    }
    if (disposers.length > 0) {
      this.scopedDisposers.set(agent.id, disposers);
    }
  }

  /**
   * Physically deny all OKX write/execution tools and autopilot mutation tools
   * on subagents spawned by the master trading session.
   */
  private attachToSubagent(agent: DshAgent): void {
    this.cleanupScoped(agent.id);
    const parentId = agent.session?.header?.parentSession ?? this.getMasterSessionId() ?? '';
    this.activeSubagents.set(agent.id, parentId);

    const disposers: Array<() => void> = [];
    const agentTools = getService<ToolsService>(agent.ctx, 'tools');
    const rootTools = getService<ToolsService>(this.ctx, 'tools');
    const allTools = (agentTools ?? rootTools)?.definitions() ?? [];
    const denyList = allTools
      .map((t) => t.name)
      .filter((name) => isRestrictedSubagentTool(name));

    if (agentTools && denyList.length > 0) {
      disposers.push(agentTools.restrict({ deny: denyList }));
    }

    const agentPrompt = getService<SystemPromptService>(agent.ctx, 'systemPrompt');
    if (agentPrompt) {
      disposers.push(
        agentPrompt.section({
          name: 'okx-autopilot-subagent-readonly',
          order: 650,
          interpolate: false,
          text: SUBAGENT_READONLY_PROMPT,
        }),
      );
    }

    if (disposers.length > 0) {
      this.scopedDisposers.set(agent.id, disposers);
    }
  }

  /**
   * Root prompt hooks scoped dynamically by `context.agent ?? context.scope`.
   * Ensures both newly created sessions AND existing sessions bound later
   * always receive the master trading charter and live sentinel context card.
   */
  private installGlobalPromptHooks(): void {
    this.cleanupGlobalPrompts();
    const promptSvc = getService<SystemPromptService>(this.ctx, 'systemPrompt');
    if (!promptSvc) return;

    const resolveTargetAgent = (assembleCtx: { readonly agent?: DshAgent; readonly scope?: object }): DshAgent | undefined => {
      const candidate = assembleCtx.agent ?? (assembleCtx.scope as DshAgent | undefined);
      if (candidate && typeof candidate.id === 'string') {
        return candidate;
      }
      return undefined;
    };

    this.globalPromptDisposers.push(
      promptSvc.section({
        name: 'okx-autopilot-charter-global',
        order: 655,
        interpolate: false,
        text: (assembleCtx) => {
          const scopeAgent = resolveTargetAgent(assembleCtx);
          if (!scopeAgent) return '';
          if (this.scopedDisposers.has(scopeAgent.id)) return '';
          if (this.isMasterAgent(scopeAgent)) {
            return buildFullMasterPrompt(this.store.getConfig().customUserPrompt);
          }
          if (this.isMasterDescendantSubagent(scopeAgent)) {
            return SUBAGENT_READONLY_PROMPT;
          }
          return '';
        },
      }),
      promptSvc.context({
        name: 'okx-autopilot-live-card-global',
        order: 655,
        interpolate: false,
        required: true,
        text: (assembleCtx) => {
          const scopeAgent = resolveTargetAgent(assembleCtx);
          if (!scopeAgent) return '';
          if (this.scopedDisposers.has(scopeAgent.id)) return '';
          if (this.isMasterAgent(scopeAgent)) {
            return this.callbacks.getLiveContextCard();
          }
          return '';
        },
      }),
    );
  }

  private cleanupGlobalPrompts(): void {
    for (const fn of this.globalPromptDisposers) {
      try {
        fn();
      } catch {
        // Ignore disposer errors
      }
    }
    this.globalPromptDisposers = [];
  }

  private cleanupScoped(sessionId: SessionId): void {
    const list = this.scopedDisposers.get(sessionId);
    if (!list) return;
    for (const fn of list) {
      try {
        fn();
      } catch {
        // Ignore disposer errors
      }
    }
    this.scopedDisposers.delete(sessionId);
  }
}
