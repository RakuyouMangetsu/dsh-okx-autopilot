import {
  API_ROUTES,
  type ApiErrorResponse,
  type ApiOkResponse,
  type CreateWatchRequest,
  type CredentialsTestResponse,
  type DashboardStreamEvent,
  type SafeStopResult,
  type SessionListItem,
  type UpdateConfigRequest,
  type UpdateWatchRequest,
} from '../shared/protocol.js';
import type { AutopilotConfig, AutopilotDashboardState, WatchRule } from '../shared/types.js';

function resolveHostUrl(path: string): string {
  const relative = path.replace(/^\/+/, '');
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL(relative, document.baseURI).href;
  }
  return path;
}

function getCarrierFetch(): typeof fetch {
  const g = globalThis as unknown as { __DSH_TRANSPORT__?: { fetch?: typeof fetch } };
  return g.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch.bind(globalThis);
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const carrier = getCarrierFetch();
  const res = await carrier(resolveHostUrl(url), {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: ApiOkResponse<T> | ApiErrorResponse;
  try {
    json = JSON.parse(text) as ApiOkResponse<T> | ApiErrorResponse;
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 120) || 'empty response'}`);
  }
  if (!res.ok || !json.ok) {
    const errMsg = !json.ok ? json.error : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return json.data;
}

export const autopilotApi = {
  getState(): Promise<AutopilotDashboardState> {
    return requestJson<AutopilotDashboardState>(API_ROUTES.state);
  },

  listSessions(): Promise<SessionListItem[]> {
    return requestJson<SessionListItem[]>(API_ROUTES.sessions);
  },

  bindSession(sessionId: string | null): Promise<{ masterSessionId: string | null }> {
    return requestJson(API_ROUTES.bindSession, {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    });
  },

  createMasterSession(): Promise<{ masterSessionId: string }> {
    return requestJson(API_ROUTES.createSession, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  updateConfig(patch: UpdateConfigRequest): Promise<AutopilotConfig> {
    return requestJson<AutopilotConfig>(API_ROUTES.config, {
      method: 'POST',
      body: JSON.stringify(patch),
    });
  },

  reloadCredentials(): Promise<AutopilotDashboardState['credentials']> {
    return requestJson(API_ROUTES.credentialsReload, {
      method: 'POST',
      body: '{}',
    });
  },

  initCredentialsTemplate(): Promise<{
    created: boolean;
    resolvedPath: string;
    message: string;
    credentials: AutopilotDashboardState['credentials'];
  }> {
    return requestJson(API_ROUTES.credentialsInitTemplate, {
      method: 'POST',
      body: '{}',
    });
  },

  testCredentials(): Promise<CredentialsTestResponse> {
    return requestJson<CredentialsTestResponse>(API_ROUTES.credentialsTest, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  pause(): Promise<{ paused: boolean }> {
    return requestJson(API_ROUTES.pause, { method: 'POST', body: '{}' });
  },

  resume(): Promise<{ paused: boolean }> {
    return requestJson(API_ROUTES.resume, { method: 'POST', body: '{}' });
  },

  triggerNow(): Promise<{ delivered: boolean; message: string }> {
    return requestJson(API_ROUTES.triggerNow, { method: 'POST', body: '{}' });
  },

  safeStop(): Promise<SafeStopResult> {
    return requestJson<SafeStopResult>(API_ROUTES.safeStop, { method: 'POST', body: '{}' });
  },

  createWatch(body: CreateWatchRequest): Promise<WatchRule> {
    return requestJson<WatchRule>(API_ROUTES.watches, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  updateWatch(watchId: string, patch: UpdateWatchRequest): Promise<WatchRule> {
    return requestJson<WatchRule>(API_ROUTES.watchesUpdate, {
      method: 'POST',
      body: JSON.stringify({ watchId, patch }),
    });
  },

  deleteWatch(watchId: string): Promise<{ deleted: boolean }> {
    return requestJson(API_ROUTES.watchesDelete, {
      method: 'POST',
      body: JSON.stringify({ watchId }),
    });
  },

  subscribeStream(
    onSnapshot: (state: AutopilotDashboardState) => void,
    onError?: (err: string) => void,
  ): () => void {
    const g = globalThis as unknown as { __DSH_TRANSPORT__?: { fetch?: typeof fetch } };
    // Under Electron desktop carrier or when EventSource is unavailable, poll cleanly via carrier fetch
    if (typeof EventSource === 'undefined' || g.__DSH_TRANSPORT__?.fetch !== undefined) {
      const timer = setInterval(() => {
        void autopilotApi.getState().then(onSnapshot).catch((e) => onError?.(String(e)));
      }, 2000);
      return () => clearInterval(timer);
    }

    const es = new EventSource(resolveHostUrl(API_ROUTES.stream), { withCredentials: true });
    es.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(ev.data) as DashboardStreamEvent;
        if (parsed.type === 'snapshot' && parsed.data) {
          onSnapshot(parsed.data);
        }
      } catch {
        // Ignore malformed SSE frames
      }
    };
    es.onerror = () => {
      onError?.('SSE stream reconnecting...');
    };
    return () => {
      es.close();
    };
  },
};
