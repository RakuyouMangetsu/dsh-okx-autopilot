import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  getService,
  type ConnectionFetchMethod,
  type HostConnectionService,
  type HostContext,
  type SessionControllerService,
} from '../shared/dsh-contracts.js';
import {
  API_ROUTES,
  type CreateWatchRequest,
  type SafeStopResult,
  type SessionListItem,
  type UpdateConfigRequest,
  type UpdateWatchRequest,
} from '../shared/protocol.js';
import type { AutopilotDashboardState } from '../shared/types.js';
import type { MasterSessionGuard } from './agent/session-guard.js';
import type { AdaptiveHeartbeat } from './engine/heartbeat.js';
import type { ConditionWatcher } from './engine/watcher.js';
import type { OkxCredentialManager } from './okx/auth.js';
import type { OkxRestSynchronizer } from './okx/rest-sync.js';
import type { AutopilotStore } from './store.js';

// ============================================================================
// Host Shared Connection Fetch API Surface for Client Cockpit Dashboard
// Registers exact routes on DSH `ctx.connection.fetch` (works seamlessly in
// both Electron desktop carrier and Web browser).
// Read-only market observation + scheduling/watch management only.
// Deliberately provides NO manual close/cancel/order endpoints.
// ============================================================================

export interface RemoteServerDeps {
  readonly ctx: HostContext;
  readonly store: AutopilotStore;
  readonly credentials: OkxCredentialManager;
  readonly restSync: OkxRestSynchronizer;
  readonly guard: MasterSessionGuard;
  readonly heartbeat: AdaptiveHeartbeat;
  readonly watcher: ConditionWatcher;
  readonly getDashboardState: () => Promise<AutopilotDashboardState>;
  readonly onConfigUpdated: () => Promise<void>;
  readonly onCredentialsUpdated: () => Promise<void>;
  readonly onPauseChanged: (paused: boolean) => Promise<void>;
  readonly onSafeStop: () => Promise<SafeStopResult>;
}

interface FetchSseSubscriber {
  readonly send: (frame: string) => void;
  readonly close: () => void;
}

const ROUTE_TABLE: ReadonlyArray<{ readonly path: string; readonly methods: readonly ConnectionFetchMethod[] }> = [
  { path: API_ROUTES.state, methods: ['GET'] },
  { path: API_ROUTES.stream, methods: ['GET'] },
  { path: API_ROUTES.sessions, methods: ['GET'] },
  { path: API_ROUTES.bindSession, methods: ['POST'] },
  { path: API_ROUTES.createSession, methods: ['POST'] },
  { path: API_ROUTES.config, methods: ['POST'] },
  { path: API_ROUTES.credentialsReload, methods: ['POST'] },
  { path: API_ROUTES.credentialsInitTemplate, methods: ['POST'] },
  { path: API_ROUTES.credentialsTest, methods: ['POST'] },
  { path: API_ROUTES.pause, methods: ['POST'] },
  { path: API_ROUTES.resume, methods: ['POST'] },
  { path: API_ROUTES.triggerNow, methods: ['POST'] },
  { path: API_ROUTES.safeStop, methods: ['POST'] },
  { path: API_ROUTES.watches, methods: ['GET', 'POST'] },
  { path: API_ROUTES.watchesUpdate, methods: ['POST'] },
  { path: API_ROUTES.watchesDelete, methods: ['POST'] },
];

export class AutopilotRemoteServer {
  private sseSubscribers = new Set<FetchSseSubscriber>();
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private routeDisposers: Array<() => Promise<void> | void> = [];

  constructor(private readonly deps: RemoteServerDeps) {}

  start(): void {
    const conn = getService<HostConnectionService>(this.deps.ctx, 'connection');
    if (conn?.fetch) {
      for (const spec of ROUTE_TABLE) {
        this.routeDisposers.push(
          conn.fetch.register({
            path: spec.path,
            methods: spec.methods,
            requestBody: 'buffered',
            fetch: (request) => this.handleFetch(request),
          }),
        );
      }
    }

    this.keepaliveTimer = setInterval(() => {
      for (const sub of Array.from(this.sseSubscribers)) {
        try {
          sub.send(': keepalive\n\n');
        } catch {
          this.sseSubscribers.delete(sub);
        }
      }
    }, 15_000);
  }

  stop(): void {
    for (const dispose of this.routeDisposers) {
      try {
        void dispose();
      } catch {
        // Ignore teardown errors
      }
    }
    this.routeDisposers = [];

    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const sub of Array.from(this.sseSubscribers)) {
      try {
        sub.close();
      } catch {
        // Ignore close errors
      }
    }
    this.sseSubscribers.clear();
  }

  scheduleBroadcast(): void {
    if (this.sseSubscribers.size === 0 || this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      void this.broadcastNow();
    }, 120);
  }

  async broadcastNow(): Promise<void> {
    if (this.sseSubscribers.size === 0) return;
    const state = await this.deps.getDashboardState();
    const frame = `data: ${JSON.stringify({ type: 'snapshot', data: state })}\n\n`;
    for (const sub of Array.from(this.sseSubscribers)) {
      try {
        sub.send(frame);
      } catch {
        this.sseSubscribers.delete(sub);
      }
    }
  }

  /**
   * Standard Web Fetch handler registered on DSH `ctx.connection.fetch`.
   */
  async handleFetch(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '');

    try {
      // --- SSE live stream ---
      if (method === 'GET' && path === API_ROUTES.stream) {
        const initial = await this.deps.getDashboardState();
        const encoder = new TextEncoder();
        let subscriber: FetchSseSubscriber | null = null;

        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => {
            subscriber = {
              send: (frame) => controller.enqueue(encoder.encode(frame)),
              close: () => {
                try {
                  controller.close();
                } catch {
                  // Already closed
                }
              },
            };
            this.sseSubscribers.add(subscriber);
            subscriber.send(`data: ${JSON.stringify({ type: 'snapshot', data: initial })}\n\n`);

            request.signal.addEventListener(
              'abort',
              () => {
                if (subscriber) {
                  this.sseSubscribers.delete(subscriber);
                  subscriber.close();
                }
              },
              { once: true },
            );
          },
          cancel: () => {
            if (subscriber) {
              this.sseSubscribers.delete(subscriber);
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
          },
        });
      }

      // --- Snapshot ---
      if (method === 'GET' && path === API_ROUTES.state) {
        const state = await this.deps.getDashboardState();
        return jsonResponse(200, { ok: true, data: state });
      }

      // --- Sessions ---
      if (method === 'GET' && path === API_ROUTES.sessions) {
        const items = await this.listBindableSessions();
        return jsonResponse(200, { ok: true, data: items });
      }

      if (method === 'POST' && path === API_ROUTES.bindSession) {
        const body = (await parseJsonBody(request)) as { sessionId?: string | null };
        const sessionId =
          typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
        await this.deps.guard.bindMasterSession(sessionId);
        this.deps.heartbeat.reschedule();
        return jsonResponse(200, { ok: true, data: { masterSessionId: sessionId } });
      }

      if (method === 'POST' && path === API_ROUTES.createSession) {
        const sc = this.sessionController();
        if (!sc) {
          return jsonResponse(503, { ok: false, error: 'sessionController unavailable' });
        }
        const created = await sc.create({});
        await this.deps.guard.bindMasterSession(created.sessionId);
        this.deps.heartbeat.reschedule();
        return jsonResponse(200, { ok: true, data: { masterSessionId: created.sessionId } });
      }

      // --- Config (supports POST and PATCH for test compat) ---
      if ((method === 'POST' || method === 'PATCH') && path === API_ROUTES.config) {
        const patch = (await parseJsonBody(request)) as UpdateConfigRequest;
        const updated = await this.deps.store.updateConfig({
          ...patch,
          ...(patch.currentIntervalSec !== undefined
            ? { lastIntervalSource: 'human', lastIntervalReason: 'Updated from dashboard settings' }
            : {}),
        });
        await this.deps.onConfigUpdated();
        return jsonResponse(200, { ok: true, data: updated });
      }

      // --- Independent read-only OKX token file controls ---
      if (method === 'POST' && path === API_ROUTES.credentialsReload) {
        await this.deps.onCredentialsUpdated();
        const desc = await this.deps.credentials.describe();
        return jsonResponse(200, { ok: true, data: desc });
      }

      if (method === 'POST' && path === API_ROUTES.credentialsInitTemplate) {
        const initRes = this.deps.credentials.initTemplateFile();
        const desc = await this.deps.credentials.describe();
        return jsonResponse(200, { ok: true, data: { ...initRes, credentials: desc } });
      }

      if (method === 'POST' && path === API_ROUTES.credentialsTest) {
        const env = this.deps.store.getConfig().environment;
        const result = await this.deps.restSync.testConnection(env);
        return jsonResponse(200, { ok: true, data: result });
      }

      // --- Scheduler controls ---
      if (method === 'POST' && path === API_ROUTES.pause) {
        await this.deps.onPauseChanged(true);
        return jsonResponse(200, { ok: true, data: { paused: true } });
      }

      if (method === 'POST' && path === API_ROUTES.resume) {
        await this.deps.onPauseChanged(false);
        return jsonResponse(200, { ok: true, data: { paused: false } });
      }

      if (method === 'POST' && path === API_ROUTES.triggerNow) {
        const outcome = await this.deps.heartbeat.triggerNow();
        return jsonResponse(200, { ok: true, data: outcome });
      }

      if (method === 'POST' && path === API_ROUTES.safeStop) {
        const outcome = await this.deps.onSafeStop();
        return jsonResponse(200, { ok: true, data: outcome });
      }

      // --- Watch CRUD ---
      if (method === 'GET' && path === API_ROUTES.watches) {
        return jsonResponse(200, { ok: true, data: this.deps.watcher.listWatches() });
      }

      if (method === 'POST' && path === API_ROUTES.watches) {
        const body = (await parseJsonBody(request)) as CreateWatchRequest;
        const created = await this.deps.watcher.addWatch(body, 'human');
        return jsonResponse(201, { ok: true, data: created });
      }

      if (method === 'POST' && path === API_ROUTES.watchesUpdate) {
        const body = (await parseJsonBody(request)) as { watchId?: string; patch?: UpdateWatchRequest };
        if (!body.watchId || !body.patch) {
          return jsonResponse(400, { ok: false, error: 'watchId and patch are required' });
        }
        const updated = await this.deps.watcher.updateWatch(body.watchId, body.patch);
        if (!updated) {
          return jsonResponse(404, { ok: false, error: `Watch ${body.watchId} not found` });
        }
        return jsonResponse(200, { ok: true, data: updated });
      }

      if (method === 'POST' && path === API_ROUTES.watchesDelete) {
        const body = (await parseJsonBody(request)) as { watchId?: string };
        if (!body.watchId) {
          return jsonResponse(400, { ok: false, error: 'watchId is required' });
        }
        const deleted = await this.deps.watcher.removeWatch(body.watchId);
        return jsonResponse(
          deleted ? 200 : 404,
          deleted ? { ok: true, data: { deleted: true } } : { ok: false, error: 'Not found' },
        );
      }

      // Legacy path-param support for direct unit tests
      if (path.startsWith(`${API_ROUTES.watches}/`)) {
        const watchId = decodeURIComponent(path.slice(API_ROUTES.watches.length + 1));
        if (method === 'PATCH') {
          const patch = (await parseJsonBody(request)) as UpdateWatchRequest;
          const updated = await this.deps.watcher.updateWatch(watchId, patch);
          return updated
            ? jsonResponse(200, { ok: true, data: updated })
            : jsonResponse(404, { ok: false, error: `Watch ${watchId} not found` });
        }
        if (method === 'DELETE') {
          const deleted = await this.deps.watcher.removeWatch(watchId);
          return jsonResponse(
            deleted ? 200 : 404,
            deleted ? { ok: true, data: { deleted: true } } : { ok: false, error: 'Not found' },
          );
        }
      }

      return jsonResponse(404, { ok: false, error: `Unknown autopilot route: ${method} ${path}` });
    } catch (err) {
      return jsonResponse(400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Node IncomingMessage/ServerResponse adapter delegating to `handleFetch`
   * (retained for direct HTTP test harnesses).
   */
  async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = `http://127.0.0.1${req.url ?? '/'}`;
    let bodyText: string | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      bodyText = Buffer.concat(chunks).toString('utf8');
    }

    const request = new Request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(bodyText !== undefined ? { body: bodyText } : {}),
    });

    const response = await this.handleFetch(request);
    const headersObj: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      headersObj[k] = v;
    });
    res.writeHead(response.status, headersObj);
    res.end(await response.text());
  }

  private sessionController(): SessionControllerService | undefined {
    return getService<SessionControllerService>(this.deps.ctx, 'sessionController');
  }

  private async listBindableSessions(): Promise<SessionListItem[]> {
    const sc = this.sessionController();
    if (!sc) return [];
    const masterId = this.deps.guard.getMasterSessionId();
    const res = await sc.list({}, new AbortController().signal);
    return res.items
      .filter((item) => item.origin !== 'subagent')
      .map((item) => ({
        sessionId: item.sessionId,
        title: extractSessionTitle(item),
        cwd: item.cwd,
        running: item.running,
        updatedAt: item.updatedAt,
        isMaster: item.sessionId === masterId,
      }))
      .sort((a, b) => {
        if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      });
  }
}

function extractSessionTitle(item: {
  readonly title?: string;
  readonly projections?: { readonly values?: Readonly<Record<string, unknown>> };
}): string | undefined {
  if (typeof item.title === 'string' && item.title.trim()) {
    return item.title.trim();
  }
  const projTitle = item.projections?.values?.title;
  if (typeof projTitle === 'string' && projTitle.trim()) {
    return projTitle.trim();
  }
  if (projTitle && typeof projTitle === 'object' && 'title' in projTitle) {
    const nested = (projTitle as { readonly title?: unknown }).title;
    if (typeof nested === 'string' && nested.trim()) {
      return nested.trim();
    }
  }
  return undefined;
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

async function parseJsonBody(request: Request): Promise<unknown> {
  const raw = (await request.text()).trim();
  if (!raw) return {};
  return JSON.parse(raw);
}
