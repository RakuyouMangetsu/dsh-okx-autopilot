import type {
  AutopilotConfig,
  AutopilotDashboardState,
  OkxEnvironment,
  WatchCondition,
  WatchCategory,
  WatchPriority,
  WatchRepeatMode,
  WatchRule,
} from './types.js';

// ============================================================================
// Host <-> Client HTTP/SSE API Protocol
// Strictly read-only market observation + scheduling/watch management.
// Deliberately NO manual trade/close/cancel-order endpoints.
// ============================================================================

export const API_PREFIX = '/api/okx-autopilot';

export const API_ROUTES = {
  state: `${API_PREFIX}/state`,
  stream: `${API_PREFIX}/stream`,
  sessions: `${API_PREFIX}/sessions`,
  bindSession: `${API_PREFIX}/session/bind`,
  createSession: `${API_PREFIX}/session/create`,
  config: `${API_PREFIX}/config`,
  credentials: `${API_PREFIX}/credentials`,
  credentialsReload: `${API_PREFIX}/credentials/reload`,
  credentialsInitTemplate: `${API_PREFIX}/credentials/init-template`,
  credentialsTest: `${API_PREFIX}/credentials/test`,
  pause: `${API_PREFIX}/control/pause`,
  resume: `${API_PREFIX}/control/resume`,
  triggerNow: `${API_PREFIX}/control/trigger-now`,
  safeStop: `${API_PREFIX}/control/safe-stop`,
  watches: `${API_PREFIX}/watches`,
  watchesUpdate: `${API_PREFIX}/watches/update`,
  watchesDelete: `${API_PREFIX}/watches/delete`,
} as const;

export interface UpdateConfigRequest {
  readonly environment?: OkxEnvironment;
  readonly credentialsFilePath?: string;
  readonly defaultIntervalSec?: number;
  readonly minIntervalSec?: number;
  readonly maxIntervalSec?: number;
  readonly currentIntervalSec?: number;
  readonly resetTimerOnActiveTurn?: boolean;
  readonly coalesceWindowMs?: number;
  readonly compactionWarnRatio?: number;
  readonly compactionCriticalRatio?: number;
  readonly watchedInstruments?: string[];
  readonly customUserPrompt?: string;
}

export interface SaveCredentialsRequest {
  readonly apiKey: string;
  readonly secretKey: string;
  readonly passphrase: string;
}

export interface CredentialsTestResponse {
  readonly ok: boolean;
  readonly environment: OkxEnvironment;
  readonly message: string;
  readonly totalEqUsdt?: number;
  readonly positionsCount?: number;
  readonly openOrdersCount?: number;
  readonly latencyMs: number;
}

export interface CreateWatchRequest {
  readonly category: WatchCategory;
  readonly condition: WatchCondition;
  readonly priority: WatchPriority;
  readonly repeatMode: WatchRepeatMode;
  readonly cooldownSeconds?: number;
  readonly expiresAtMs?: number;
  readonly note: string;
}

export interface UpdateWatchRequest {
  readonly condition?: WatchCondition;
  readonly priority?: WatchPriority;
  readonly repeatMode?: WatchRepeatMode;
  readonly cooldownSeconds?: number;
  readonly expiresAtMs?: number | null;
  readonly note?: string;
  readonly enabled?: boolean;
}

export interface SessionListItem {
  readonly sessionId: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly running: boolean;
  readonly updatedAt: number;
  readonly isMaster: boolean;
}

export interface DashboardStreamEvent {
  readonly type: 'snapshot';
  readonly data: AutopilotDashboardState;
}

export interface ApiOkResponse<T = unknown> {
  readonly ok: true;
  readonly data: T;
}

export interface ApiErrorResponse {
  readonly ok: false;
  readonly error: string;
}

export type WatchMutationResponse = ApiOkResponse<WatchRule> | ApiErrorResponse;

export interface SafeStopResult {
  readonly paused: true;
  readonly clearedWatchesCount: number;
  readonly delivered: boolean;
  readonly mode: 'wakeup' | 'steer' | 'queue' | 'skipped';
  readonly message: string;
}
