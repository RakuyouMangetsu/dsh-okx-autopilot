import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CommandDefinition, DshAgent, HostContext, ToolDefinition } from '../src/shared/dsh-contracts.js';
import { API_ROUTES } from '../src/shared/protocol.js';
import { createAutopilotRuntime } from '../src/host/index.js';

function createHttpCall(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
) {
  return async (method: string, path: string, body?: unknown) => {
    const rawBody = body !== undefined ? JSON.stringify(body) : '';
    const req = Readable.from(rawBody ? [rawBody] : []) as unknown as IncomingMessage;
    (req as any).method = method;
    (req as any).url = path;

    let statusCode = 200;
    const chunks: string[] = [];
    const res = {
      writeHead: (code: number) => {
        statusCode = code;
        return res;
      },
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
      end: (chunk?: string) => {
        if (chunk) chunks.push(chunk);
      },
    } as unknown as ServerResponse;

    await handler(req, res);
    const text = chunks.join('');
    return {
      statusCode,
      json: text ? JSON.parse(text) : null,
    };
  };
}

test('AutopilotRuntime end-to-end simulation: HTTP cockpit API, master tools, slash commands, no manual trade endpoints, archive auto-pause', async () => {
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>();
  const registeredTools = new Map<string, { def: ToolDefinition; when?: (c: { agent: DshAgent }) => boolean | Promise<boolean> }>();
  const registeredCommands = new Map<string, CommandDefinition>();
  const prompts: unknown[] = [];

  const masterAgent: DshAgent = {
    id: 'master_trading_session',
    session: { id: 'master_trading_session', header: { id: 'master_trading_session', createdAt: 1000 } },
  };
  const otherAgent: DshAgent = {
    id: 'random_coding_session',
    session: { id: 'random_coding_session', header: { id: 'random_coding_session', createdAt: 1000 } },
  };

  const ctx: HostContext = {
    agents: {
      get: (id) => (id === masterAgent.id ? masterAgent : id === otherAgent.id ? otherAgent : undefined),
      list: () => [masterAgent, otherAgent],
    },
    sessionController: {
      resolveAgent: async () => ({ agent: masterAgent }),
      list: async () => ({
        items: [
          {
            sessionId: masterAgent.id,
            running: false,
            blank: false,
            updatedAt: 2000,
            cwd: 'E:\\trading',
            projections: { values: { title: { title: 'OKX 实盘主交易员' } } },
          },
          { sessionId: otherAgent.id, title: 'Code Chat', running: false, blank: false, updatedAt: 1500 },
        ],
      }),
      create: async () => ({ sessionId: 'created_master_2' }),
      prompt: async (req) => {
        prompts.push(req);
        return { accepted: true };
      },
      state: async () => ({ cursor: 0, active: true, running: false, queue: null, pendingInput: [] }),
    },
    tools: {
      register: (def, opts) => {
        registeredTools.set(def.name, { def, when: opts?.when });
        return () => registeredTools.delete(def.name);
      },
      restrict: () => () => {},
      definitions: () => Array.from(registeredTools.values()).map((x) => ({ name: x.def.name })),
    },
    commands: {
      register: (def) => {
        registeredCommands.set(def.name, def);
        return () => registeredCommands.delete(def.name);
      },
    },
    get: () => undefined,
    on: (ev, fn) => {
      const arr = listeners.get(ev) ?? [];
      arr.push(fn);
      listeners.set(ev, arr);
      return () => {};
    },
    effect: () => () => {},
  };

  const runtime = createAutopilotRuntime(ctx, {
    autoConnectWs: false,
    persistFilePath: null,
    wakeupOnStartup: false,
  });
  await runtime.start();

  const call = createHttpCall((req, res) => runtime.remote.handleRequest(req, res));

  // 1. Bind master session via HTTP API & verify projection title extraction
  const sessionsRes = await call('GET', API_ROUTES.sessions);
  assert.equal(sessionsRes.statusCode, 200);
  assert.equal(sessionsRes.json.data[0].title, 'OKX 实盘主交易员');

  const bindRes = await call('POST', API_ROUTES.bindSession, { sessionId: masterAgent.id });
  assert.equal(bindRes.statusCode, 200);
  assert.equal(bindRes.json.data.masterSessionId, masterAgent.id);

  // 2. Verify master-only tool visibility
  const setIntervalTool = registeredTools.get('autopilot_set_interval')!;
  assert.equal(await setIntervalTool.when?.({ agent: masterAgent }), true);
  assert.equal(await setIntervalTool.when?.({ agent: otherAgent }), false);

  // 3. Execute master tool to change interval
  const toolOut = (await setIntervalTool.def.execute(
    { intervalSeconds: 300, reason: 'Active ETH setup' },
    { callId: 'c1', name: 'autopilot_set_interval', arguments: {}, agent: masterAgent, signal: new AbortController().signal },
  )) as { accepted: boolean; currentIntervalSec: number };
  assert.equal(toolOut.accepted, true);
  assert.equal(toolOut.currentIntervalSec, 300);

  // 3b. Verify autopilot_watch_add & autopilot_watch_list return strictly lossless JSON (no undefined keys)
  const watchAddTool = registeredTools.get('autopilot_watch_add')!;
  const watchListTool = registeredTools.get('autopilot_watch_list')!;
  const addedRule = await watchAddTool.def.execute(
    {
      category: 'price',
      condition: { kind: 'price_gte', instId: 'ETH-USDT-SWAP', priceField: 'last', threshold: 1425 },
      priority: 'urgent',
      repeatMode: 'once',
      note: 'ETH trailing TP trigger',
    },
    { callId: 'c2', name: 'autopilot_watch_add', arguments: {}, agent: masterAgent, signal: new AbortController().signal },
  );
  assert.deepEqual(addedRule, JSON.parse(JSON.stringify(addedRule)));
  assert.equal('cooldownSeconds' in (addedRule as Record<string, unknown>), false);
  assert.equal('expiresAtMs' in (addedRule as Record<string, unknown>), false);

  const listedRules = await watchListTool.def.execute(
    {},
    { callId: 'c3', name: 'autopilot_watch_list', arguments: {}, agent: masterAgent, signal: new AbortController().signal },
  );
  assert.deepEqual(listedRules, JSON.parse(JSON.stringify(listedRules)));
  await runtime.watcher.removeWatch((addedRule as { id: string }).id);

  // 4. Create & delete a watch via Dashboard HTTP API
  const createdWatch = await call('POST', API_ROUTES.watches, {
    category: 'price',
    condition: { kind: 'price_lte', instId: 'ETH-USDT-SWAP', priceField: 'last', threshold: 2500 },
    priority: 'urgent',
    repeatMode: 'once',
    note: 'Support breakdown check',
  });
  assert.equal(createdWatch.statusCode, 201);
  const watchId = createdWatch.json.data.id as string;
  assert.ok(watchId.startsWith('w_'));

  // 5. Verify dashboard state reflects everything
  const stateRes = await call('GET', API_ROUTES.state);
  assert.equal(stateRes.statusCode, 200);
  assert.equal(stateRes.json.data.config.currentIntervalSec, 300);
  assert.equal(stateRes.json.data.watches.length, 1);

  const delRes = await call('DELETE', `${API_ROUTES.watches}/${watchId}`);
  assert.equal(delRes.statusCode, 200);

  // 5b. Test standalone token file init-template + hot reload via HTTP API
  const tmpDir = mkdtempSync(join(tmpdir(), 'okx-ap-e2e-'));
  const tokenFile = join(tmpDir, 'readonly.credentials.json');
  try {
    await call('PATCH', API_ROUTES.config, { credentialsFilePath: tokenFile });
    const initRes = await call('POST', API_ROUTES.credentialsInitTemplate, {});
    assert.equal(initRes.statusCode, 200);
    assert.equal(initRes.json.data.created, true);

    writeFileSync(
      tokenFile,
      JSON.stringify({ apiKey: 'e2e_ro_key_9999', secretKey: 'e2e_sec', passphrase: 'e2e_pp' }),
      'utf8',
    );
    const reloadRes = await call('POST', API_ROUTES.credentialsReload, {});
    assert.equal(reloadRes.statusCode, 200);
    assert.equal(reloadRes.json.data.configured, true);
    assert.equal(reloadRes.json.data.maskedApiKey, 'e2e_...9999');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. Verify NO manual trade/close/cancel endpoints exist
  const noClose = await call('POST', '/api/okx-autopilot/trade/close-all', {});
  assert.equal(noClose.statusCode, 404);

  // 7. Slash command /autopilot pause & status & now
  const cmd = registeredCommands.get('autopilot')!;
  const pauseOut = await cmd.handler({
    commandId: 'cmd1',
    agent: masterAgent,
    rawInput: 'pause',
    signal: new AbortController().signal,
  });
  assert.equal(pauseOut.kind, 'success');
  assert.equal(runtime.store.getConfig().paused, true);

  const resumeOut = await cmd.handler({
    commandId: 'cmd2',
    agent: masterAgent,
    rawInput: 'resume',
    signal: new AbortController().signal,
  });
  assert.equal(resumeOut.kind, 'success');
  assert.equal(runtime.store.getConfig().paused, false);

  const nowOut = await cmd.handler({
    commandId: 'cmd3',
    agent: masterAgent,
    rawInput: 'now',
    signal: new AbortController().signal,
  });
  assert.equal(nowOut.kind, 'success');
  assert.equal(prompts.length, 1);

  // 7b. Test human message resets heartbeat countdown immediately
  const beforeTick = runtime.heartbeat.getStatus().nextTickAtMs;
  await new Promise((r) => setTimeout(r, 20));
  for (const fn of listeners.get('agent/inbox/inserted') ?? []) {
    fn({ agent: masterAgent });
  }
  const afterTick = runtime.heartbeat.getStatus().nextTickAtMs;
  assert.ok(beforeTick !== null && afterTick !== null && afterTick > beforeTick);

  // 7c. Test Safe Stop button endpoint: pauses wakeup, clears all event triggers, sends urgent cancel-entry-keep-TPSL prompt
  await call('POST', API_ROUTES.watches, {
    category: 'price',
    condition: { kind: 'price_gte', instId: 'BTC-USDT-SWAP', priceField: 'last', threshold: 99999 },
    priority: 'normal',
    repeatMode: 'once',
    note: 'Should be cleared by safeStop',
  });
  assert.equal(runtime.watcher.listWatches().length, 1);
  const stopRes = await call('POST', API_ROUTES.safeStop, {});
  assert.equal(stopRes.statusCode, 200);
  assert.equal(stopRes.json.data.paused, true);
  assert.equal(stopRes.json.data.clearedWatchesCount, 1);
  assert.equal(stopRes.json.data.delivered, true);
  assert.equal(runtime.watcher.listWatches().length, 0);
  assert.equal(runtime.store.getConfig().paused, true);
  const lastPrompt = prompts[prompts.length - 1] as { content: Array<{ text: string }> };
  assert.ok(lastPrompt.content[0]!.text.includes('撤销所有尚未成交的建仓'));
  assert.ok(lastPrompt.content[0]!.text.includes('保留所有针对现有持仓的止盈止损'));
  assert.ok(lastPrompt.content[0]!.text.includes('不要平仓'));

  // 8. Archiving master session auto-pauses autopilot
  for (const fn of listeners.get('workspace/session-archived') ?? []) {
    fn({ sessionId: masterAgent.id });
  }
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(runtime.store.getConfig().paused, true);

  await runtime.stop();
});
