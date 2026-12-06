import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HostContext, SessionControllerService } from '../shared/dsh-contracts.js';
import {
  API_PREFIX,
  API_ROUTES,
  type CreateWatchRequest,
  type SaveCredentialsRequest,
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
// Host HTTP/SSE API Surface for Client Cockpit Dashboard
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
}

export class AutopilotRemoteServer {
  private sseClients = new Set<ServerResponse>();
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private unregisterRoute: (() => void) | null = null;

  constructor(private readonly deps: RemoteServerDeps) {}

  start(): void {
    const webServer = this.deps.ctx.webServer ?? this.deps.ctx.get<NonNullable<HostContext['webServer']>>('webServer');
    if (webServer) {
      this.unregisterRoute = webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: (req, res) => this.handleRequest(req, res),
      });
    }

    this.keepaliveTimer = setInterval(() => {
      for (const res of this.sseClients) {
        try {
          res.write(': keepalive\n\n');
        } catch {
          this.sseClients.delete(res);
        }
      }
    }, 15_000);
  }

  stop(): void {
    if (this.unregisterRoute) {
      this.unregisterRoute();
      this.unregisterRoute = null;
    }
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // Ignore close errors
      }
    }
    this.sseClients.clear();
  }

  scheduleBroadcast(): void {
    if (this.sseClients.size === 0 || this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      void this.broadcastNow();
    }, 120);
  }

  async broadcastNow(): Promise<void> {
    if (this.sseClients.size === 0) return;
    const state = await this.deps.getDashboardState();
    const frame = `data: ${JSON.stringify({ type: 'snapshot', data: state })}\n\n`;
    for (const res of Array.from(this.sseClients)) {
      try {
        res.write(frame);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '');

    try {
      // --- SSE live stream ---
      if (method === 'GET' && path === API_ROUTES.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        this.sseClients.add(res);
        req.on('close', () => {
          this.sseClients.delete(res);
        });
        const initial = await this.deps.getDashboardState();
        res.write(`data: ${JSON.stringify({ type: 'snapshot', data: initial })}\n\n`);
        return;
      }

      // --- Snapshot ---
      if (method === 'GET' && path === API_ROUTES.state) {
        const state = await this.deps.getDashboardState();
        sendJson(res, 200, { ok: true, data: state });
        return;
      }

      // --- Session list & binding ---
      if (method === 'GET' && path === API_ROUTES.sessions) {
        const items = await this.listBindableSessions();
        sendJson(res, 200, { ok: true, data: items });
        return;
      }

      if (method === 'POST' && path === API_ROUTES.bindSession) {
        const body = (await readJsonBody(req)) as { sessionId?: string | null };
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
        await this.deps.guard.bindMasterSession(sessionId);
        this.deps.heartbeat.reschedule();
        sendJson(res, 200, { ok: true, data: { masterSessionId: sessionId } });
        return;
      }

      if (method === 'POST' && path === API_ROUTES.createSession) {
        const sc = this.sessionController();
        if (!sc) {
          sendJson(res, 503, { ok: false, error: 'sessionController unavailable' });
          return;
        }
        const created = await sc.create({});
        await this.deps.guard.bindMasterSession(created.sessionId);
        this.deps.heartbeat.reschedule();
        sendJson(res, 200, { ok: true, data: { masterSessionId: created.sessionId } });
        return;
      }

      // --- Config ---
      if (method === 'PATCH' && path === API_ROUTES.config) {
        const patch = (await readJsonBody(req)) as UpdateConfigRequest;
        const updated = await this.deps.store.updateConfig({
          ...patch,
          ...(patch.currentIntervalSec !== undefined
            ? { lastIntervalSource: 'human', lastIntervalReason: 'Updated from dashboard settings' }
            : {}),
        });
        await this.deps.onConfigUpdated();
        sendJson(res, 200, { ok: true, data: updated });
        return;
      }

      // --- Independent read-only OKX credentials ---
      if (method === 'POST' && path === API_ROUTES.credentials) {
        const body = (await readJsonBody(req)) as SaveCredentialsRequest;
        await this.deps.credentials.save({
          apiKey: body.apiKey ?? '',
          secretKey: body.secretKey ?? '',
          passphrase: body.passphrase ?? '',
        });
        await this.deps.onCredentialsUpdated();
        const desc = await this.deps.credentials.describe();
        sendJson(res, 200, { ok: true, data: desc });
        return;
      }

      if (method === 'DELETE' && path === API_ROUTES.credentials) {
        await this.deps.credentials.clear();
        await this.deps.onCredentialsUpdated();
        const desc = await this.deps.credentials.describe();
        sendJson(res, 200, { ok: true, data: desc });
        return;
      }

      if (method === 'POST' && path === API_ROUTES.credentialsTest) {
        const env = this.deps.store.getConfig().environment;
        const result = await this.deps.restSync.testConnection(env);
        sendJson(res, 200, { ok: true, data: result });
        return;
      }

      // --- Scheduler controls ---
      if (method === 'POST' && path === API_ROUTES.pause) {
        await this.deps.onPauseChanged(true);
        sendJson(res, 200, { ok: true, data: { paused: true } });
        return;
      }

      if (method === 'POST' && path === API_ROUTES.resume) {
        await this.deps.onPauseChanged(false);
        sendJson(res, 200, { ok: true, data: { paused: false } });
        return;
      }

      if (method === 'POST' && path === API_ROUTES.triggerNow) {
        const outcome = await this.deps.heartbeat.triggerNow();
        sendJson(res, 200, { ok: true, data: outcome });
        return;
      }

      // --- Watch CRUD ---
      if (method === 'GET' && path === API_ROUTES.watches) {
        sendJson(res, 200, { ok: true, data: this.deps.watcher.listWatches() });
        return;
      }

      if (method === 'POST' && path === API_ROUTES.watches) {
        const body = (await readJsonBody(req)) as CreateWatchRequest;
        const created = await this.deps.watcher.addWatch(body, 'human');
        sendJson(res, 201, { ok: true, data: created });
        return;
      }

      if (path.startsWith(`${API_ROUTES.watches}/`)) {
        const watchId = decodeURIComponent(path.slice(API_ROUTES.watches.length + 1));
        if (method === 'PATCH') {
          const patch = (await readJsonBody(req)) as UpdateWatchRequest;
          const updated = await this.deps.watcher.updateWatch(watchId, patch);
          if (!updated) {
            sendJson(res, 404, { ok: false, error: `Watch ${watchId} not found` });
            return;
          }
          sendJson(res, 200, { ok: true, data: updated });
          return;
        }
        if (method === 'DELETE') {
          const deleted = await this.deps.watcher.removeWatch(watchId);
          sendJson(res, deleted ? 200 : 404, deleted ? { ok: true, data: { deleted: true } } : { ok: false, error: 'Not found' });
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: `Unknown autopilot route: ${method} ${path}` });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private sessionController(): SessionControllerService | undefined {
    return (
      this.deps.ctx.sessionController ??
      this.deps.ctx.get<SessionControllerService>('sessionController')
    );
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
        title: item.title,
        running: item.running,
        updatedAt: item.updatedAt,
        isMaster: item.sessionId === masterId,
      }));
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}
