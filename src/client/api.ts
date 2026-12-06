import {
  API_ROUTES,
  type ApiErrorResponse,
  type ApiOkResponse,
  type CreateWatchRequest,
  type CredentialsTestResponse,
  type DashboardStreamEvent,
  type SessionListItem,
  type UpdateConfigRequest,
  type UpdateWatchRequest,
} from '../shared/protocol.js';
import type { AutopilotConfig, AutopilotDashboardState, WatchRule } from '../shared/types.js';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const json = (await res.json()) as ApiOkResponse<T> | ApiErrorResponse;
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
      method: 'PATCH',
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

  createWatch(body: CreateWatchRequest): Promise<WatchRule> {
    return requestJson<WatchRule>(API_ROUTES.watches, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  updateWatch(watchId: string, patch: UpdateWatchRequest): Promise<WatchRule> {
    return requestJson<WatchRule>(`${API_ROUTES.watches}/${encodeURIComponent(watchId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  deleteWatch(watchId: string): Promise<{ deleted: boolean }> {
    return requestJson(`${API_ROUTES.watches}/${encodeURIComponent(watchId)}`, {
      method: 'DELETE',
    });
  },

  subscribeStream(
    onSnapshot: (state: AutopilotDashboardState) => void,
    onError?: (err: string) => void,
  ): () => void {
    if (typeof EventSource === 'undefined') {
      const timer = setInterval(() => {
        void autopilotApi.getState().then(onSnapshot).catch((e) => onError?.(String(e)));
      }, 3000);
      return () => clearInterval(timer);
    }

    const es = new EventSource(API_ROUTES.stream, { withCredentials: true });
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
