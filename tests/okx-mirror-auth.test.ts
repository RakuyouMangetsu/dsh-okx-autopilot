import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostContext } from '../src/shared/dsh-contracts.js';
import {
  buildOkxWsLoginMessage,
  OkxCredentialManager,
  signOkxRestGet,
} from '../src/host/okx/auth.js';
import { OkxRestSynchronizer } from '../src/host/okx/rest-sync.js';
import { OkxStateMirror, type MirrorEvent } from '../src/host/okx/state-mirror.js';
import { OkxWsManager, type WebSocketLike } from '../src/host/okx/ws-client.js';

function createBareCtx(): HostContext {
  return {
    get: () => undefined,
    on: () => () => {},
    effect: () => () => {},
  };
}

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  sent: string[] = [];

  constructor(public readonly url: string) {}

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  receive(payload: string | object): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.onmessage?.({ data });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

test('OKX read-only signer signs GET paths, sets demo header only in demo mode, and rejects non-v5 paths', () => {
  const creds = { apiKey: 'ak_test_1234', secretKey: 'sk_secret', passphrase: 'pass' };
  const fixedDate = new Date('2026-01-02T03:04:05.000Z');

  const liveHeaders = signOkxRestGet(creds, '/api/v5/account/balance', 'live', fixedDate);
  assert.equal(liveHeaders['OK-ACCESS-KEY'], 'ak_test_1234');
  assert.equal(liveHeaders['OK-ACCESS-TIMESTAMP'], '2026-01-02T03:04:05.000Z');
  assert.ok(liveHeaders['OK-ACCESS-SIGN'] && liveHeaders['OK-ACCESS-SIGN'].length > 10);
  assert.equal(liveHeaders['x-simulated-trading'], undefined);

  const demoHeaders = signOkxRestGet(creds, '/api/v5/account/balance', 'demo', fixedDate);
  assert.equal(demoHeaders['x-simulated-trading'], '1');

  assert.throws(() => signOkxRestGet(creds, '/trade/order', 'live', fixedDate));

  const loginMsg = buildOkxWsLoginMessage(creds, fixedDate.getTime());
  assert.equal(loginMsg.op, 'login');
  assert.equal(loginMsg.args[0].apiKey, 'ak_test_1234');
  assert.equal(loginMsg.args[0].timestamp, String(Math.floor(fixedDate.getTime() / 1000)));
});

test('OkxStateMirror computes liquidation distance, TP/SL protection transitions, and rolling windows', () => {
  const mirror = new OkxStateMirror();

  // Rolling price window
  mirror.upsertTicker({ instId: 'BTC-USDT-SWAP', last: '100000', open24h: '98000', ts: '1000000' }, 1_000_000);
  mirror.upsertTicker({ instId: 'BTC-USDT-SWAP', last: '103000', open24h: '98000', ts: '1060000' }, 1_060_000);
  const pct = mirror.getPriceChangePct('BTC-USDT-SWAP', 120, 1_060_000);
  assert.ok(pct !== null && Math.abs(pct - 3.0) < 0.01);

  // Rolling equity drawdown
  mirror.upsertAccount({ totalEq: '10000', availEq: '8000', upl: '0', mgnRatio: '5.0', uTime: '1000000' }, 1_000_000);
  mirror.upsertAccount({ totalEq: '9500', availEq: '7500', upl: '-500', mgnRatio: '3.2', uTime: '1060000' }, 1_060_000);
  const dd = mirror.getEquityDrawdownPct(300, 1_060_000);
  assert.ok(dd !== null && Math.abs(dd - 5.0) < 0.01);

  // Unprotected position -> partial -> protected
  mirror.upsertPosition({
    posId: 'pos1',
    instId: 'BTC-USDT-SWAP',
    instType: 'SWAP',
    mgnMode: 'cross',
    posSide: 'long',
    pos: '10',
    avgPx: '100000',
    markPx: '100000',
    liqPx: '90000',
    lever: '10',
    upl: '0',
    uplRatio: '0',
    notionalUsd: '10000',
  });
  let snap = mirror.getSnapshot();
  assert.equal(snap.positions.length, 1);
  assert.equal(snap.positions[0]!.tpSlStatus, 'unprotected');
  assert.equal(snap.unprotectedPositionsCount, 1);
  assert.ok(Math.abs((snap.positions[0]!.liqDistancePct ?? 0) - 10) < 0.01);

  // Partial SL covering 4 of 10 contracts
  mirror.upsertAlgoOrder({
    algoId: 'algo_part',
    instId: 'BTC-USDT-SWAP',
    ordType: 'conditional',
    side: 'sell',
    posSide: 'long',
    sz: '4',
    slTriggerPx: '96000',
    state: 'live',
  });
  snap = mirror.getSnapshot();
  assert.equal(snap.positions[0]!.tpSlStatus, 'partial');
  assert.equal(snap.unprotectedPositionsCount, 1);

  // Full SL via closeFraction='1'
  mirror.upsertAlgoOrder({
    algoId: 'algo_full',
    instId: 'BTC-USDT-SWAP',
    ordType: 'oco',
    side: 'sell',
    posSide: 'long',
    closeFraction: '1',
    tpTriggerPx: '110000',
    slTriggerPx: '95500',
    state: 'live',
  });
  snap = mirror.getSnapshot();
  assert.equal(snap.positions[0]!.tpSlStatus, 'protected');
  assert.equal(snap.unprotectedPositionsCount, 0);
  assert.equal(snap.positions[0]!.takeProfitTriggerPx, 110000);
});

test('OkxCredentialManager hot-reads standalone token file, initializes template without overwriting, and diagnoses malformed files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'okx-ap-creds-'));
  const tokenPath = join(dir, 'okx-readonly.credentials.json');
  try {
    const ctx = createBareCtx();
    const mgr = new OkxCredentialManager(ctx, { getFilePath: () => tokenPath });

    // 1. Missing file
    let desc = await mgr.describe();
    assert.equal(desc.configured, false);
    assert.equal(desc.status, 'file_not_found');

    // 2. Init template file creates blank JSON with missing_fields status
    const init1 = mgr.initTemplateFile();
    assert.equal(init1.created, true);
    desc = await mgr.describe();
    assert.equal(desc.configured, false);
    assert.equal(desc.status, 'missing_fields');

    // 3. Invalid JSON is accurately diagnosed
    writeFileSync(tokenPath, '{ bad json', 'utf8');
    desc = await mgr.describe();
    assert.equal(desc.configured, false);
    assert.equal(desc.status, 'invalid_json');

    // 4. User fills valid read-only credentials -> hot-read succeeds immediately
    writeFileSync(
      tokenPath,
      JSON.stringify({ apiKey: 'ro_key_12345678', secretKey: 'ro_sec_abc', passphrase: 'ro_pp' }),
      'utf8',
    );
    desc = await mgr.describe();
    assert.equal(desc.configured, true);
    assert.equal(desc.status, 'configured');
    assert.equal(desc.maskedApiKey, 'ro_k...5678');
    assert.equal(desc.source, 'token_file');

    const resolved = await mgr.resolve();
    assert.equal(resolved?.apiKey, 'ro_key_12345678');

    // 5. initTemplateFile refuses to overwrite an existing file
    const init2 = mgr.initTemplateFile();
    assert.equal(init2.created, false);
    assert.equal((await mgr.resolve())?.apiKey, 'ro_key_12345678');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OkxRestSynchronizer hydrates mirror and reconciles vanished open orders from history', async () => {
  const ctx = createBareCtx();
  const creds = new OkxCredentialManager(ctx, { getFilePath: () => join(tmpdir(), 'nonexistent-okx-token-1.json') });
  creds.setMemoryOverride({ apiKey: 'ak_ro', secretKey: 'sk_ro', passphrase: 'pp' });

  const mirror = new OkxStateMirror();
  const events: MirrorEvent[] = [];
  mirror.onEvent((e) => events.push(e));

  // Pre-existing open order before disconnect
  mirror.upsertOrder({
    ordId: 'ord_vanished',
    instId: 'ETH-USDT-SWAP',
    side: 'buy',
    ordType: 'limit',
    px: '3000',
    sz: '2',
    accFillSz: '0',
    state: 'live',
  });

  const mockFetch = async (url: string): Promise<Response> => {
    const json = (data: unknown[]) =>
      new Response(JSON.stringify({ code: '0', msg: '', data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    if (url.includes('/account/balance')) {
      return json([{ totalEq: '25000', availEq: '20000', upl: '120', mgnRatio: '8.5' }]);
    }
    if (url.includes('/account/positions')) {
      return json([]);
    }
    if (url.includes('/trade/orders-pending')) {
      return json([]); // ord_vanished is no longer pending!
    }
    if (url.includes('/trade/orders-history')) {
      return json([
        {
          ordId: 'ord_vanished',
          instId: 'ETH-USDT-SWAP',
          side: 'buy',
          ordType: 'limit',
          px: '3000',
          sz: '2',
          accFillSz: '2',
          avgPx: '2999.5',
          state: 'filled',
        },
      ]);
    }
    return json([]);
  };

  const sync = new OkxRestSynchronizer(creds, mirror, { fetchImpl: mockFetch });
  const res = await sync.syncAll('demo');
  assert.equal(res.ok, true);
  assert.equal(mirror.getSnapshot().account?.totalEqUsdt, 25000);
  assert.equal(mirror.getSnapshot().openOrders.length, 0);

  const filledEv = events.find(
    (e) => e.type === 'order_changed' && e.order.ordId === 'ord_vanished' && e.order.state === 'filled',
  );
  assert.ok(filledEv, 'Vanished order should be reconciled as filled from history');

  const testRes = await sync.testConnection('demo');
  assert.equal(testRes.ok, true);
  assert.equal(testRes.totalEqUsdt, 25000);
});

test('OkxWsManager connects all 3 channels, authenticates private/business, and streams updates into mirror', async () => {
  const ctx = createBareCtx();
  const creds = new OkxCredentialManager(ctx, { getFilePath: () => join(tmpdir(), 'nonexistent-okx-token-2.json') });
  creds.setMemoryOverride({ apiKey: 'ak_ws', secretKey: 'sk_ws', passphrase: 'pp' });

  const mirror = new OkxStateMirror();
  const mockFetch = async () =>
    new Response(JSON.stringify({ code: '0', msg: '', data: [] }), { status: 200 });
  const restSync = new OkxRestSynchronizer(creds, mirror, { fetchImpl: mockFetch });

  const createdSockets: MockWebSocket[] = [];
  const wsMgr = new OkxWsManager(creds, mirror, restSync, {
    wsFactory: (url) => {
      const s = new MockWebSocket(url);
      createdSockets.push(s);
      return s;
    },
  });

  await wsMgr.start('live', ['BTC-USDT-SWAP']);
  assert.equal(createdSockets.length, 3);

  const pub = createdSockets.find((s) => s.url.includes('/public'))!;
  const priv = createdSockets.find((s) => s.url.includes('/private'))!;
  const biz = createdSockets.find((s) => s.url.includes('/business'))!;

  pub.open();
  assert.ok(pub.sent.some((m) => m.includes('BTC-USDT-SWAP') && m.includes('tickers')));
  pub.receive({ arg: { channel: 'tickers' }, data: [{ instId: 'BTC-USDT-SWAP', last: '91234.5' }] });
  assert.equal(mirror.getSnapshot().tickers['BTC-USDT-SWAP']?.last, 91234.5);

  priv.open();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(priv.sent.some((m) => m.includes('"op":"login"')));
  priv.receive({ event: 'login', code: '0', msg: '' });
  assert.ok(priv.sent.some((m) => m.includes('"channel":"positions"')));

  biz.open();
  await new Promise((r) => setTimeout(r, 10));
  biz.receive({ event: 'login', code: '0', msg: '' });
  assert.ok(biz.sent.some((m) => m.includes('"channel":"orders-algo"')));
  biz.receive({
    arg: { channel: 'orders-algo' },
    data: [{ algoId: 'a1', instId: 'BTC-USDT-SWAP', ordType: 'conditional', side: 'sell', slTriggerPx: '88000', state: 'live' }],
  });
  assert.equal(mirror.getSnapshot().algoOrders.length, 1);

  wsMgr.stop();
});
