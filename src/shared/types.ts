import { z } from 'zod';

// ============================================================================
// Core Domain Models & Zod Schemas
// ============================================================================

export const OkxEnvironmentSchema = z.enum(['live', 'demo']);
export type OkxEnvironment = z.infer<typeof OkxEnvironmentSchema>;

export const WatchPrioritySchema = z.enum(['urgent', 'normal']);
export type WatchPriority = z.infer<typeof WatchPrioritySchema>;

export const WatchRepeatModeSchema = z.enum(['once', 'cooldown']);
export type WatchRepeatMode = z.infer<typeof WatchRepeatModeSchema>;

export const WatchSourceSchema = z.enum(['agent', 'human']);
export type WatchSource = z.infer<typeof WatchSourceSchema>;

// --- 5 Categories of Watch Conditions ---
export const PriceWatchConditionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('price_gte'),
    instId: z.string().min(1),
    priceField: z.enum(['last', 'mark']).default('last'),
    threshold: z.number().positive(),
  }),
  z.object({
    kind: z.literal('price_lte'),
    instId: z.string().min(1),
    priceField: z.enum(['last', 'mark']).default('last'),
    threshold: z.number().positive(),
  }),
  z.object({
    kind: z.literal('price_breakout_range'),
    instId: z.string().min(1),
    priceField: z.enum(['last', 'mark']).default('last'),
    lower: z.number().positive(),
    upper: z.number().positive(),
  }),
  z.object({
    kind: z.literal('pct_change_window'),
    instId: z.string().min(1),
    windowSeconds: z.number().int().min(30).max(86400),
    thresholdPct: z.number().positive(),
    direction: z.enum(['up', 'down', 'both']).default('both'),
  }),
]);

export const OrderWatchConditionSchema = z.object({
  kind: z.literal('order_status'),
  instId: z.string().min(1).optional(),
  ordId: z.string().min(1).optional(),
  algoId: z.string().min(1).optional(),
  targetStates: z
    .array(z.enum(['filled', 'partially_filled', 'canceled', 'triggered', 'effective', 'order_failed']))
    .min(1),
});

export const PositionWatchConditionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('position_upl_threshold'),
    instId: z.string().min(1),
    posSide: z.enum(['net', 'long', 'short']).optional(),
    metric: z.enum(['upl_usdt', 'roe_pct']),
    operator: z.enum(['gte', 'lte']),
    threshold: z.number(),
  }),
  z.object({
    kind: z.literal('position_liq_distance'),
    instId: z.string().min(1).optional(),
    maxDistancePct: z.number().positive().max(100),
  }),
  z.object({
    kind: z.literal('position_size_change'),
    instId: z.string().min(1),
    posSide: z.enum(['net', 'long', 'short']).optional(),
  }),
]);

export const AccountWatchConditionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('account_mgn_ratio'),
    minMarginRatioPct: z.number().positive(),
  }),
  z.object({
    kind: z.literal('account_equity_drawdown'),
    windowSeconds: z.number().int().min(60).max(86400),
    maxDrawdownPct: z.number().positive().max(100),
  }),
]);

export const ScheduledWatchConditionSchema = z.object({
  kind: z.literal('scheduled_reminder'),
  triggerAtMs: z.number().int().positive(),
});

export const WatchConditionSchema = z.union([
  PriceWatchConditionSchema,
  OrderWatchConditionSchema,
  PositionWatchConditionSchema,
  AccountWatchConditionSchema,
  ScheduledWatchConditionSchema,
]);
export type WatchCondition = z.infer<typeof WatchConditionSchema>;

export const WatchCategorySchema = z.enum([
  'price',
  'order',
  'position',
  'account',
  'schedule',
]);
export type WatchCategory = z.infer<typeof WatchCategorySchema>;

export const WatchRuleSchema = z.object({
  id: z.string().min(1),
  category: WatchCategorySchema,
  condition: WatchConditionSchema,
  priority: WatchPrioritySchema,
  repeatMode: WatchRepeatModeSchema,
  cooldownSeconds: z.number().int().min(1).max(86400).optional(),
  expiresAtMs: z.number().int().positive().optional(),
  note: z.string().min(1).max(1000),
  source: WatchSourceSchema,
  enabled: z.boolean(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
  lastTriggeredAtMs: z.number().int().optional(),
  triggerCount: z.number().int().min(0),
});
export type WatchRule = z.infer<typeof WatchRuleSchema>;

// --- Autopilot Configuration ---
export const DEFAULT_CREDENTIALS_FILE_PATH = '~/.okx-autopilot/okx-readonly.credentials.json';

export const AutopilotConfigSchema = z.object({
  enabled: z.boolean(),
  paused: z.boolean(),
  environment: OkxEnvironmentSchema,
  credentialsFilePath: z.string().min(1).default(DEFAULT_CREDENTIALS_FILE_PATH),
  masterSessionId: z.string().nullable(),
  // Heartbeat
  defaultIntervalSec: z.number().int().min(30).max(86400),
  minIntervalSec: z.number().int().min(30).max(86400),
  maxIntervalSec: z.number().int().min(60).max(86400),
  currentIntervalSec: z.number().int().min(30).max(86400),
  lastIntervalReason: z.string(),
  lastIntervalSource: z.enum(['default', 'agent', 'human']),
  resetTimerOnActiveTurn: z.boolean(),
  // Dispatcher
  coalesceWindowMs: z.number().int().min(200).max(10000),
  // Compaction negotiation
  compactionWarnRatio: z.number().min(0.4).max(0.95),
  compactionCriticalRatio: z.number().min(0.5).max(0.98),
  // Extra public symbols always watched (e.g. BTC-USDT-SWAP)
  watchedInstruments: z.array(z.string()),
  // User custom trading rules appended to master prompt
  customUserPrompt: z.string(),
});
export type AutopilotConfig = z.infer<typeof AutopilotConfigSchema>;

export const DEFAULT_AUTOPILOT_CONFIG: AutopilotConfig = {
  enabled: true,
  paused: false,
  environment: 'live',
  credentialsFilePath: DEFAULT_CREDENTIALS_FILE_PATH,
  masterSessionId: null,
  defaultIntervalSec: 900,
  minIntervalSec: 60,
  maxIntervalSec: 14400,
  currentIntervalSec: 900,
  lastIntervalReason: 'Initial default interval',
  lastIntervalSource: 'default',
  resetTimerOnActiveTurn: true,
  coalesceWindowMs: 1500,
  compactionWarnRatio: 0.75,
  compactionCriticalRatio: 0.88,
  watchedInstruments: ['BTC-USDT-SWAP', 'ETH-USDT-SWAP'],
  customUserPrompt: '',
};

// --- OKX Live Read-Only Mirror Types ---
export type WsConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface WsChannelStatus {
  readonly channel: 'public' | 'private' | 'business';
  readonly state: WsConnectionState;
  readonly latencyMs: number | null;
  readonly lastMessageAtMs: number | null;
  readonly lastError: string | null;
}

export interface TickerSnapshot {
  readonly instId: string;
  readonly last: number;
  readonly markPx: number | null;
  readonly bidPx: number | null;
  readonly askPx: number | null;
  readonly open24h: number | null;
  readonly chg24hPct: number | null;
  readonly updatedAtMs: number;
}

export interface AccountSnapshot {
  readonly totalEqUsdt: number;
  readonly availEqUsdt: number;
  readonly uplUsdt: number;
  readonly mgnRatioPct: number | null;
  readonly imrUsdt: number;
  readonly mmrUsdt: number;
  readonly updatedAtMs: number;
}

export type TpSlCoverageStatus = 'protected' | 'partial' | 'unprotected';

export interface PositionSnapshot {
  readonly posId: string;
  readonly instId: string;
  readonly instType: string;
  readonly mgnMode: 'cross' | 'isolated';
  readonly posSide: 'net' | 'long' | 'short';
  readonly pos: number;
  readonly availPos: number;
  readonly avgPx: number;
  readonly markPx: number;
  readonly liqPx: number | null;
  readonly liqDistancePct: number | null;
  readonly lever: number;
  readonly uplUsdt: number;
  readonly uplRatioPct: number;
  readonly notionalUsd: number;
  readonly tpSlStatus: TpSlCoverageStatus;
  readonly linkedAlgoIds: readonly string[];
  readonly stopLossTriggerPx: number | null;
  readonly takeProfitTriggerPx: number | null;
  readonly updatedAtMs: number;
}

export interface OrderSnapshot {
  readonly ordId: string;
  readonly clOrdId?: string;
  readonly instId: string;
  readonly instType: string;
  readonly side: 'buy' | 'sell';
  readonly posSide: 'net' | 'long' | 'short';
  readonly ordType: string;
  readonly tdMode: string;
  readonly px: number | null;
  readonly sz: number;
  readonly accFillSz: number;
  readonly avgPx: number | null;
  readonly state: string;
  readonly reduceOnly: boolean;
  readonly attachAlgoOrdsCount: number;
  readonly updatedAtMs: number;
}

export interface AlgoOrderSnapshot {
  readonly algoId: string;
  readonly instId: string;
  readonly instType: string;
  readonly ordType: string; // conditional | oco | trigger | move_order_stop | ...
  readonly side: 'buy' | 'sell';
  readonly posSide: 'net' | 'long' | 'short';
  readonly tdMode: string;
  readonly sz: number | null;
  readonly closeFraction: string | null;
  readonly tpTriggerPx: number | null;
  readonly tpOrdPx: number | null;
  readonly slTriggerPx: number | null;
  readonly slOrdPx: number | null;
  readonly triggerPx: number | null;
  readonly callbackRatio: number | null;
  readonly state: string;
  readonly reduceOnly: boolean;
  readonly updatedAtMs: number;
}

export interface OkxLiveSnapshot {
  readonly environment: OkxEnvironment;
  readonly credentialsConfigured: boolean;
  readonly channels: readonly WsChannelStatus[];
  readonly account: AccountSnapshot | null;
  readonly positions: readonly PositionSnapshot[];
  readonly openOrders: readonly OrderSnapshot[];
  readonly algoOrders: readonly AlgoOrderSnapshot[];
  readonly tickers: Record<string, TickerSnapshot>;
  readonly lastRestSyncAtMs: number | null;
  readonly unprotectedPositionsCount: number;
}

// --- Heartbeat & Compaction Runtime State ---
export interface HeartbeatStatus {
  readonly active: boolean;
  readonly paused: boolean;
  readonly currentIntervalSec: number;
  readonly minIntervalSec: number;
  readonly maxIntervalSec: number;
  readonly lastIntervalReason: string;
  readonly lastIntervalSource: 'default' | 'agent' | 'human';
  readonly nextTickAtMs: number | null;
  readonly lastTickAtMs: number | null;
}

export type CompactionPhase =
  | 'normal'
  | 'awaiting_decision'
  | 'delayed'
  | 'pre_compact_check'
  | 'pending_idle_compact'
  | 'compacting';

export const CompactionStateSchema = z.object({
  phase: z.enum([
    'normal',
    'awaiting_decision',
    'delayed',
    'pre_compact_check',
    'pending_idle_compact',
    'compacting',
  ]),
  pressureTokens: z.number().nullable(),
  contextWindow: z.number().nullable(),
  pressureRatio: z.number().nullable(),
  warnThreshold: z.number(),
  criticalThreshold: z.number(),
  delayedUntilMs: z.number().nullable(),
  delayReason: z.string().nullable(),
  delayCount: z.number().int().min(0),
  lastCompactedAtMs: z.number().nullable(),
  lastError: z.string().nullable(),
});
export type CompactionState = z.infer<typeof CompactionStateSchema>;

// --- Timeline & Audit ---
export const TimelineEntryKindSchema = z.enum([
  'heartbeat_wakeup',
  'heartbeat_skipped',
  'interval_changed',
  'watch_triggered',
  'dispatch_wakeup',
  'dispatch_steer',
  'dispatch_queue',
  'compaction_prompted',
  'compaction_delayed',
  'compaction_precheck',
  'compaction_completed',
  'compaction_error',
  'ws_status',
  'system',
]);
export type TimelineEntryKind = z.infer<typeof TimelineEntryKindSchema>;

export const TimelineEntrySchema = z.object({
  id: z.string(),
  timestampMs: z.number().int(),
  kind: TimelineEntryKindSchema,
  severity: z.enum(['info', 'warn', 'urgent', 'error']),
  title: z.string(),
  detail: z.string(),
  deliveryMode: z.enum(['wakeup', 'steer', 'queue', 'skipped', 'none']).optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type TimelineEntry = z.infer<typeof TimelineEntrySchema>;

// --- Master Session Live Status ---
export interface MasterAgentStatus {
  readonly sessionId: string | null;
  readonly state: 'unbound' | 'cold' | 'idle' | 'running';
  readonly activeSubagentCount: number;
  readonly activeSubagentIds: readonly string[];
}

export type CredentialsFileStatus =
  | 'configured'
  | 'file_not_found'
  | 'missing_fields'
  | 'invalid_json'
  | 'read_error';

// --- Unified Dashboard Snapshot pushed over SSE / REST ---
export interface AutopilotDashboardState {
  readonly config: AutopilotConfig;
  readonly credentials: {
    readonly configured: boolean;
    readonly status: CredentialsFileStatus;
    readonly filePath: string;
    readonly resolvedPath: string;
    readonly maskedApiKey?: string;
    readonly source?: string;
    readonly error?: string;
  };
  readonly masterAgent: MasterAgentStatus;
  readonly heartbeat: HeartbeatStatus;
  readonly compaction: CompactionState;
  readonly okx: OkxLiveSnapshot;
  readonly watches: readonly WatchRule[];
  readonly timeline: readonly TimelineEntry[];
  readonly builtInPromptPreview: string;
  readonly serverTimeMs: number;
}
