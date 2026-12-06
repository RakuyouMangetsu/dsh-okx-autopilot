import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  DshAgent,
  HostContext,
  SessionPromptRequest,
  ToolRestriction,
} from '../src/shared/dsh-contracts.js';
import {
  loadBuiltInMasterPrompt,
} from '../src/host/agent/prompts.js';
import {
  isRestrictedSubagentTool,
  MasterSessionGuard,
} from '../src/host/agent/session-guard.js';
import { CompactionCoordinator } from '../src/host/engine/compaction.js';
import { EventDispatcher } from '../src/host/engine/dispatcher.js';
import { OkxStateMirror } from '../src/host/okx/state-mirror.js';
import { AutopilotStore } from '../src/host/store.js';

function createMockHostRuntime() {
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>();
  const agentsMap = new Map<string, DshAgent>();
  const prompts: SessionPromptRequest[] = [];
  let compactCalls = 0;
  let pressure = { pressureTokens: 10000, contextWindow: 100000 };

  const globalTools = [
    { name: 'mcp__OKX-LIVE__market_get_ticker' },
    { name: 'mcp__OKX-LIVE__market_get_candles' },
    { name: 'mcp__OKX-LIVE__news_get_latest' },
    { name: 'mcp__OKX-LIVE__smartmoney_get_signal_overview_by_filter' },
    { name: 'mcp__OKX-LIVE__account_get_positions' },
    { name: 'mcp__OKX-LIVE__swap_place_order' },
    { name: 'mcp__OKX-LIVE__swap_place_algo_order' },
    { name: 'mcp__OKX-LIVE__swap_close_position' },
    { name: 'mcp__OKX-LIVE__spot_place_order' },
    { name: 'mcp__OKX-LIVE__account_transfer' },
    { name: 'mcp__OKX-LIVE__grid_create_order' },
    { name: 'autopilot_set_interval' },
    { name: 'autopilot_watch_add' },
  ];

  const ctx: HostContext = {
    agents: {
      get: (id) => agentsMap.get(id),
      list: () => Array.from(agentsMap.values()),
    },
    tools: {
      register: () => () => {},
      restrict: () => () => {},
      definitions: () => globalTools,
    },
    sessionController: {
      resolveAgent: async (id) => {
        const a = agentsMap.get(id);
        return a ? { agent: a } : { error: 'not found' };
      },
      list: async () => ({ items: [] }),
      create: async () => ({ sessionId: 'new_s' }),
      prompt: async (req) => {
        prompts.push(req);
        return { accepted: true };
      },
      state: async () => ({ cursor: 0, active: true, running: false, queue: null, pendingInput: [] }),
    },
    tokenMeter: {
      contextPressure: () => pressure,
    },
    compaction: {
      compactNow: async () => {
        compactCalls += 1;
        pressure = { pressureTokens: 12000, contextWindow: 100000 };
        return { compactionId: `cmp_${compactCalls}`, shadowedTokenCount: 65000 };
      },
    },
    get: () => undefined,
    on: (event, fn) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    effect: () => () => {},
  };

  const emit = (event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(payload);
    }
  };

  const makeAgent = (
    id: string,
    header: Partial<{ parentSession: string; origin: 'subagent' }> = {},
  ) => {
    const restrictions: ToolRestriction[] = [];
    const sections: string[] = [];
    const agent: DshAgent = {
      id,
      session: {
        id,
        header: {
          id,
          createdAt: Date.now(),
          ...header,
        },
      },
      ctx: {
        ...ctx,
        tools: {
          register: () => () => {},
          restrict: (f) => {
            restrictions.push(f);
            return () => {};
          },
          definitions: () => globalTools,
        },
        systemPrompt: {
          section: (s) => {
            sections.push(s.name);
            return () => {};
          },
          context: () => () => {},
        },
      },
    };
    agentsMap.set(id, agent);
    return { agent, restrictions, sections };
  };

  return {
    ctx,
    emit,
    makeAgent,
    prompts,
    setPressure: (tokens: number, windowSize = 100000) => {
      pressure = { pressureTokens: tokens, contextWindow: windowSize };
    },
    getCompactCalls: () => compactCalls,
  };
}

test('loadBuiltInMasterPrompt loads finalized user MASTER_SESSION_PROMPT.md directly', () => {
  const prompt = loadBuiltInMasterPrompt();
  assert.ok(prompt.includes('用户自定义交易纪律（高优先级）'));
  assert.ok(prompt.includes('不得超过账户总权益的10%'));
  assert.ok(prompt.includes('小本薄利'));
  assert.ok(prompt.includes('V字K线'));
});

test('MasterSessionGuard restricts all OKX write tools on subagents (including nested) while keeping master unrestricted', async () => {
  assert.equal(isRestrictedSubagentTool('mcp__OKX-LIVE__swap_place_order'), true);
  assert.equal(isRestrictedSubagentTool('mcp__OKX-LIVE__swap_close_position'), true);
  assert.equal(isRestrictedSubagentTool('mcp__OKX-LIVE__account_transfer'), true);
  assert.equal(isRestrictedSubagentTool('autopilot_set_interval'), true);
  assert.equal(isRestrictedSubagentTool('mcp__OKX-LIVE__market_get_candles'), false);
  assert.equal(isRestrictedSubagentTool('mcp__OKX-LIVE__news_get_latest'), false);
  assert.equal(isRestrictedSubagentTool('mcp__OKX-LIVE__smartmoney_get_signal_overview_by_filter'), false);
  assert.equal(isRestrictedSubagentTool('mcp__OKX-LIVE__account_get_positions'), false);

  const host = createMockHostRuntime();
  const store = new AutopilotStore({ persistFilePath: null });
  const guard = new MasterSessionGuard(host.ctx, store, {
    getLiveContextCard: () => 'live card',
  });
  guard.start();

  const master = host.makeAgent('master_1');
  await guard.bindMasterSession('master_1');
  host.emit('agent/created', { agent: master.agent });

  // Master agent receives charter prompt and has ZERO tool restrictions
  assert.equal(master.restrictions.length, 0);
  assert.ok(master.sections.includes('okx-autopilot-master-charter'));

  // Child subagent spawned by master -> write tools denied, read tools kept
  const child = host.makeAgent('sub_1', { origin: 'subagent', parentSession: 'master_1' });
  host.emit('agent/created', { agent: child.agent });
  assert.equal(child.restrictions.length, 1);
  const denied = child.restrictions[0]!.deny ?? [];
  assert.ok(denied.includes('mcp__OKX-LIVE__swap_place_order'));
  assert.ok(denied.includes('mcp__OKX-LIVE__spot_place_order'));
  assert.ok(denied.includes('mcp__OKX-LIVE__account_transfer'));
  assert.ok(denied.includes('autopilot_set_interval'));
  assert.ok(!denied.includes('mcp__OKX-LIVE__market_get_ticker'));
  assert.ok(!denied.includes('mcp__OKX-LIVE__news_get_latest'));
  assert.ok(!denied.includes('mcp__OKX-LIVE__account_get_positions'));
  assert.ok(child.sections.includes('okx-autopilot-subagent-readonly'));

  // Nested grandchild subagent is ALSO restricted
  const grandchild = host.makeAgent('sub_2', { origin: 'subagent', parentSession: 'sub_1' });
  host.emit('agent/created', { agent: grandchild.agent });
  assert.equal(grandchild.restrictions.length, 1);
  assert.equal(guard.getMasterAgentStatusView().activeSubagentCount, 2);

  // Unrelated ordinary session is NOT touched
  const other = host.makeAgent('ordinary_chat');
  host.emit('agent/created', { agent: other.agent });
  assert.equal(other.restrictions.length, 0);
  assert.equal(other.sections.length, 0);

  guard.stop();
});

test('MasterSessionGuard injects charter and live context into an already-existing session immediately upon binding', async () => {
  const registeredGlobalSections: Array<{ name: string; text: string | ((ctx: any) => string); interpolate?: boolean }> = [];
  const registeredGlobalContexts: Array<{ name: string; text: string | ((ctx: any) => string); required?: boolean }> = [];

  const host = createMockHostRuntime();
  const rootCtx: HostContext = {
    ...host.ctx,
    systemPrompt: {
      section: (s) => {
        registeredGlobalSections.push(s);
        return () => {
          const idx = registeredGlobalSections.indexOf(s);
          if (idx >= 0) registeredGlobalSections.splice(idx, 1);
        };
      },
      context: (c) => {
        registeredGlobalContexts.push(c);
        return () => {
          const idx = registeredGlobalContexts.indexOf(c);
          if (idx >= 0) registeredGlobalContexts.splice(idx, 1);
        };
      },
    },
  };

  const store = new AutopilotStore({ persistFilePath: null });
  const guard = new MasterSessionGuard(rootCtx, store, {
    getLiveContextCard: () => 'LIVE_SENTINEL_CARD_CONTENT',
  });
  guard.start();

  // Existing session already created BEFORE being bound as master (and without scoped agent.ctx)
  const existingAgent: DshAgent = {
    id: 'existing_session_99',
    session: { id: 'existing_session_99', header: { id: 'existing_session_99', createdAt: 1000 } },
  };

  // Before binding: global hooks emit empty strings for this session
  const evalSection = () => {
    const s = registeredGlobalSections[0]!;
    return typeof s.text === 'function' ? s.text({ agent: existingAgent, scope: existingAgent }) : s.text;
  };
  const evalContext = () => {
    const c = registeredGlobalContexts[0]!;
    return typeof c.text === 'function' ? c.text({ agent: existingAgent, scope: existingAgent }) : c.text;
  };
  assert.equal(evalSection(), '');
  assert.equal(evalContext(), '');

  // Bind existing session as master -> immediately injects charter + required live context card!
  await guard.bindMasterSession('existing_session_99');
  assert.equal(registeredGlobalSections[0]!.interpolate, false);
  assert.equal(registeredGlobalContexts[0]!.required, true);
  assert.ok(evalSection().includes('离线防线优先'));
  assert.equal(evalContext(), 'LIVE_SENTINEL_CARD_CONTENT');

  guard.stop();
});

test('CompactionCoordinator negotiates at warn threshold, supports delay + pre-compact TP/SL check, and runs compactNow on idle', async () => {
  const host = createMockHostRuntime();
  const store = new AutopilotStore({ persistFilePath: null });
  await store.updateConfig({
    masterSessionId: 'master_1',
    compactionWarnRatio: 0.75,
    compactionCriticalRatio: 0.88,
  });

  const mirror = new OkxStateMirror();
  // Create an unprotected position
  mirror.upsertPosition({
    posId: 'pos_btc',
    instId: 'BTC-USDT-SWAP',
    posSide: 'long',
    pos: '5',
    avgPx: '90000',
    markPx: '91000',
    liqPx: '80000',
    lever: '5',
  });

  const guard = new MasterSessionGuard(host.ctx, store, {
    getLiveContextCard: () => '',
  });
  guard.start();
  const master = host.makeAgent('master_1');
  await guard.bindMasterSession('master_1');

  const dispatcher = new EventDispatcher(host.ctx, store, guard);
  const comp = new CompactionCoordinator(host.ctx, store, mirror, dispatcher);
  comp.start();

  // 1. Cross warn threshold (76%) -> prompts master agent to decide immediate vs delayed
  host.setPressure(76000, 100000);
  await comp.onMasterIdle(master.agent);
  assert.equal(store.getCompactionState().phase, 'awaiting_decision');
  assert.equal(host.prompts.length, 1);
  assert.ok(host.prompts[0]!.content[0]!.text.includes('压缩协商'));
  assert.ok(host.prompts[0]!.content[0]!.text.includes('BTC-USDT-SWAP'));

  // 2. Master chooses to delay compaction by 10 minutes
  const delayRes = await comp.planByAgent({
    action: 'delay',
    delaySeconds: 600,
    reason: 'Watching breakout candle close',
  });
  assert.equal(delayRes.accepted, true);
  assert.equal(store.getCompactionState().phase, 'delayed');
  assert.equal(store.getCompactionState().delayCount, 1);

  // 3. Pressure escalates to critical threshold (89%) -> triggers pre-compaction TP/SL check early
  host.setPressure(89000, 100000);
  await comp.onMasterIdle(master.agent);
  assert.equal(store.getCompactionState().phase, 'pre_compact_check');
  assert.equal(host.prompts.length, 2);
  assert.ok(host.prompts[1]!.content[0]!.text.includes('压缩前安全核查'));

  // 4. Attempting compact_after_turn while position is unprotected -> soft warning asks to add SL
  const blockedByUnprotected = await comp.planByAgent({
    action: 'compact_after_turn',
    tpSlVerified: true,
  });
  assert.equal(blockedByUnprotected.accepted, false);
  assert.equal(blockedByUnprotected.unprotectedPositions.length, 1);
  assert.ok(blockedByUnprotected.message.includes('BTC-USDT-SWAP'));

  // 5. Agent adds exchange-side SL algo order -> mirror marks position protected -> compact_after_turn succeeds
  mirror.upsertAlgoOrder({
    algoId: 'sl_1',
    instId: 'BTC-USDT-SWAP',
    ordType: 'oco',
    side: 'sell',
    posSide: 'long',
    closeFraction: '1',
    tpTriggerPx: '98000',
    slTriggerPx: '88000',
    state: 'live',
  });
  const approved = await comp.planByAgent({
    action: 'compact_after_turn',
    tpSlVerified: true,
  });
  assert.equal(approved.accepted, true);
  assert.equal(store.getCompactionState().phase, 'pending_idle_compact');

  // 6. Turn ends (master transitions to idle) -> executes compactNow() automatically!
  await comp.onMasterIdle(master.agent);
  assert.equal(host.getCompactCalls(), 1);
  assert.equal(store.getCompactionState().phase, 'normal');
  assert.ok(store.getCompactionState().lastCompactedAtMs !== null);

  comp.stop();
  dispatcher.dispose();
  guard.stop();
});
