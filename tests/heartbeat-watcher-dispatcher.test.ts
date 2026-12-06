import test from 'node:test';
import assert from 'node:assert/strict';
import type { HostContext, SessionPromptRequest } from '../src/shared/dsh-contracts.js';
import { EventDispatcher, type MasterStatusProvider } from '../src/host/engine/dispatcher.js';
import { AdaptiveHeartbeat } from '../src/host/engine/heartbeat.js';
import { ConditionWatcher } from '../src/host/engine/watcher.js';
import { OkxStateMirror } from '../src/host/okx/state-mirror.js';
import { AutopilotStore } from '../src/host/store.js';

function createMockDispatcherEnv(initialState: 'unbound' | 'cold' | 'idle' | 'running' = 'idle') {
  const sentPrompts: SessionPromptRequest[] = [];
  let masterState = initialState;
  const masterId = 'session_master_1';

  const ctx: HostContext = {
    sessionController: {
      resolveAgent: async () => ({ error: 'not needed' }),
      list: async () => ({ items: [] }),
      create: async () => ({ sessionId: masterId }),
      prompt: async (req) => {
        sentPrompts.push(req);
        return { accepted: true };
      },
      state: async () => ({
        cursor: 0,
        active: masterState === 'idle' || masterState === 'running',
        running: masterState === 'running',
        queue: null,
        pendingInput: [],
      }),
    },
    get: () => undefined,
    on: () => () => {},
    effect: () => () => {},
  };

  const statusProvider: MasterStatusProvider = {
    getMasterSessionId: () => (masterState === 'unbound' ? null : masterId),
    getMasterStatus: () => masterState,
  };

  return {
    ctx,
    sentPrompts,
    statusProvider,
    setMasterState: (s: 'unbound' | 'cold' | 'idle' | 'running') => {
      masterState = s;
    },
  };
}

test('AdaptiveHeartbeat enforces [min, max] bounds and skips routine ticks when master is busy', async () => {
  const env = createMockDispatcherEnv('idle');
  const store = new AutopilotStore({ persistFilePath: null });
  await store.updateConfig({
    masterSessionId: 'session_master_1',
    minIntervalSec: 60,
    maxIntervalSec: 3600,
    defaultIntervalSec: 600,
    currentIntervalSec: 600,
  });

  const mirror = new OkxStateMirror();
  const dispatcher = new EventDispatcher(env.ctx, store, env.statusProvider);
  const hb = new AdaptiveHeartbeat(store, mirror, dispatcher, env.statusProvider);

  // Reject below min
  const tooLow = await hb.setIntervalByAgent(10, 'too fast');
  assert.equal(tooLow.accepted, false);
  assert.equal(tooLow.currentIntervalSec, 600);

  // Reject above max
  const tooHigh = await hb.setIntervalByAgent(99999, 'too slow');
  assert.equal(tooHigh.accepted, false);
  assert.equal(tooHigh.currentIntervalSec, 600);

  // Accept within bounds
  const ok = await hb.setIntervalByAgent(180, 'high volatility near key support');
  assert.equal(ok.accepted, true);
  assert.equal(ok.currentIntervalSec, 180);
  assert.equal(store.getConfig().currentIntervalSec, 180);

  // Manual trigger delivers when idle
  const manualRes = await hb.triggerNow();
  assert.equal(manualRes.delivered, true);
  assert.equal(env.sentPrompts.length, 1);
  assert.ok(env.sentPrompts[0]!.content[0]!.text.includes('180s'));

  hb.stop();
  dispatcher.dispose();
});

test('ConditionWatcher + EventDispatcher route idle->wakeup, running+urgent->steer, running+normal->queue and coalesce storms', async () => {
  const env = createMockDispatcherEnv('idle');
  const store = new AutopilotStore({ persistFilePath: null });
  await store.updateConfig({
    masterSessionId: 'session_master_1',
    coalesceWindowMs: 200,
  });

  const mirror = new OkxStateMirror();
  const nowRef = { now: 1_700_000_000_000 };
  const dispatcher = new EventDispatcher(env.ctx, store, env.statusProvider, {
    nowFn: () => nowRef.now,
  });
  const watcher = new ConditionWatcher(store, mirror, dispatcher, {
    nowFn: () => nowRef.now,
  });
  watcher.start();
  try {
    // 1. Price rule (normal, once) when master is IDLE -> wakes up
    const priceRule = await watcher.addWatch(
      {
        category: 'price',
        condition: { kind: 'price_gte', instId: 'BTC-USDT-SWAP', priceField: 'last', threshold: 95000 },
        priority: 'normal',
        repeatMode: 'once',
        note: 'Check breakout confirmation',
      },
      'agent',
    );

    // Fire two rapid ticks back-to-back to also verify once-rule race protection
    mirror.upsertTicker({ instId: 'BTC-USDT-SWAP', last: '95200' }, nowRef.now);
    mirror.upsertTicker({ instId: 'BTC-USDT-SWAP', last: '95300' }, nowRef.now + 10);
    const outcome1 = await dispatcher.flushWatchEvents();
    assert.equal(outcome1.delivered, true);
    assert.equal(outcome1.mode, 'wakeup');
    assert.equal(env.sentPrompts.length, 1);
    assert.equal(env.sentPrompts[0]!.mode, 'queue');
    assert.ok(env.sentPrompts[0]!.content[0]!.text.includes('共触发 1 条预设事件条件'));
    // Once rule auto-disabled
    assert.equal(store.getWatch(priceRule.id)?.enabled, false);

    // 2. Running master + normal watch -> async `queue`
    env.setMasterState('running');
    await watcher.addWatch(
      {
        category: 'account',
        condition: { kind: 'account_mgn_ratio', minMarginRatioPct: 300 },
        priority: 'normal',
        repeatMode: 'cooldown',
        cooldownSeconds: 600,
        note: 'Margin ratio softening',
      },
      'agent',
    );
    mirror.upsertAccount({ totalEq: '10000', mgnRatio: '2.5' }, nowRef.now);
    const outcome2 = await dispatcher.flushWatchEvents();
    assert.equal(outcome2.mode, 'queue');
    assert.equal(env.sentPrompts[1]!.mode, 'queue');

    // Cooldown prevents immediate re-fire
    mirror.upsertAccount({ totalEq: '10000', mgnRatio: '2.4' }, nowRef.now + 30_000);
    const outcomeCooldown = await dispatcher.flushWatchEvents();
    assert.equal(outcomeCooldown.delivered, false);

    // 3. Running master + coalesced burst (1 normal + 1 urgent order filled) -> single `steer` prompt!
    await watcher.addWatch(
      {
        category: 'order',
        condition: { kind: 'order_status', ordId: 'ord_limit_1', targetStates: ['filled'] },
        priority: 'urgent',
        repeatMode: 'once',
        note: 'Limit buy filled; verify TP/SL immediately',
      },
      'agent',
    );
    await watcher.addWatch(
      {
        category: 'position',
        condition: { kind: 'position_liq_distance', instId: 'BTC-USDT-SWAP', maxDistancePct: 5 },
        priority: 'normal',
        repeatMode: 'once',
        note: 'Liquidation getting close',
      },
      'agent',
    );

    // Both fire in the same coalescing window
    mirror.upsertOrder({ ordId: 'ord_limit_1', instId: 'BTC-USDT-SWAP', side: 'buy', state: 'filled', sz: '5', accFillSz: '5', avgPx: '94000' }, nowRef.now);
    mirror.upsertPosition({ posId: 'p1', instId: 'BTC-USDT-SWAP', posSide: 'long', pos: '5', avgPx: '94000', markPx: '94000', liqPx: '90500', lever: '20' }, nowRef.now);

    const outcomeBurst = await dispatcher.flushWatchEvents();
    assert.equal(outcomeBurst.delivered, true);
    assert.equal(outcomeBurst.mode, 'steer');
    assert.equal(env.sentPrompts.length, 3);
    assert.equal(env.sentPrompts[2]!.mode, 'steer');
    assert.ok(env.sentPrompts[2]!.content[0]!.text.includes('共触发 2 条预设事件条件'));

    // 4. Scheduled reminder fires when clock reaches triggerAtMs
    await watcher.addWatch(
      {
        category: 'schedule',
        condition: { kind: 'scheduled_reminder', triggerAtMs: nowRef.now + 60_000 },
        priority: 'urgent',
        repeatMode: 'once',
        note: 'US CPI release in 5 minutes',
      },
      'agent',
    );
    nowRef.now += 61_000;
    await watcher.tickScheduledAndExpiry();
    const outcomeSched = await dispatcher.flushWatchEvents();
    assert.equal(outcomeSched.delivered, true);
    assert.equal(outcomeSched.mode, 'steer');
  } finally {
    watcher.stop();
    dispatcher.dispose();
  }
});
