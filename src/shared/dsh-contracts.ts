import type { ZodType } from 'zod';
import type { IncomingMessage, ServerResponse } from 'node:http';

// ============================================================================
// DeepSeek Harness (Cordis) Host & Client Structural Contracts
// Strictly aligned with live DSH Host/Client inspect schemas.
// ============================================================================

export type SessionId = string;
export type MessageId = string;
export type ToolCallId = string;
export type CredentialRef = string;
export type CredentialKey = string;

export interface SessionHeader {
  readonly id: SessionId;
  readonly createdAt: number;
  readonly cwd?: string;
  readonly parentSession?: SessionId;
  readonly isSeeded?: boolean;
  readonly origin?: 'subagent';
  readonly delegationDepth?: number;
  readonly agentPreset?: string;
}

export interface DshSession {
  readonly id: SessionId;
  readonly header: SessionHeader;
}

export interface DshAgent {
  readonly id: SessionId;
  readonly session?: DshSession;
  readonly ctx?: HostContext;
  readonly options?: {
    readonly provider?: string;
    readonly model?: string;
  };
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export type AgentStatus = 'idle' | 'running';

export interface ContentTextBlock {
  readonly type: 'text';
  readonly text: string;
}

export type ContentBlock = ContentTextBlock | Record<string, unknown>;

export interface PromptContentPart {
  readonly type: 'text';
  readonly text: string;
}

// --- Agents Service ---
export interface AgentsService {
  get(id: SessionId): DshAgent | undefined;
  list(): DshAgent[];
}

// --- Session Controller Service ---
export interface SessionPromptRequest {
  readonly requestId: string;
  readonly sessionId: SessionId;
  readonly mode: 'queue' | 'steer';
  readonly content: readonly PromptContentPart[];
  readonly clientTimeZone?: string;
}

export interface SessionState {
  readonly cursor: number;
  readonly active: boolean;
  readonly running: boolean;
  readonly queue: readonly unknown[] | null;
  readonly pendingInput: readonly ('approval' | 'question' | 'other')[];
}

export interface SessionSummary {
  readonly sessionId: SessionId;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly blank: boolean;
  readonly parentSessionId?: SessionId;
  readonly origin?: 'subagent';
  readonly cwd?: string;
  readonly title?: string;
  readonly projections?: {
    readonly values?: Readonly<Record<string, unknown>>;
  };
}

export interface SessionControllerService {
  resolveAgent(sessionId: SessionId): Promise<{ readonly agent: DshAgent } | { readonly error: unknown }>;
  list(request: { readonly cursor?: string }, signal: AbortSignal): Promise<{ readonly items: readonly SessionSummary[] }>;
  create(request: { readonly cwd?: string; readonly agentPreset?: string }): Promise<{ readonly sessionId: SessionId }>;
  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<{ readonly accepted: true }>;
  state(request: { readonly sessionId: SessionId }, signal: AbortSignal): Promise<SessionState>;
}

// --- Tools Service ---
export interface JsonSchemaNode {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchemaNode;
  enum?: Array<string | number | boolean | null>;
  description?: string;
  default?: unknown;
}

export interface ToolRunContext {
  readonly callId: ToolCallId;
  readonly name: string;
  readonly arguments: unknown;
  readonly agent?: DshAgent;
  readonly signal: AbortSignal;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: JsonSchemaNode;
    render(args: unknown, value: unknown): ContentBlock[];
  };
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
  isConcurrencySafe?(args: unknown): boolean;
}

export interface ToolRestriction {
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
}

export interface ToolsService {
  register(definition: ToolDefinition, options?: { readonly when?: (ctx: { readonly agent: DshAgent }) => boolean | Promise<boolean> }): () => void;
  restrict(filter: ToolRestriction): () => void;
  definitions(scope?: object): readonly { readonly name: string }[];
}

// --- SystemPrompt Service ---
export interface AssembleContext {
  readonly agent?: DshAgent;
  readonly scope?: object;
  readonly signal?: AbortSignal;
}

export interface PromptSection {
  readonly name: string;
  readonly order: number;
  readonly text: string | ((context: AssembleContext) => string);
  readonly interpolate?: boolean;
}

export interface PromptContext {
  readonly name: string;
  readonly order: number;
  readonly text: string | ((context: AssembleContext) => string);
  readonly interpolate?: boolean;
  readonly required?: boolean;
}

export interface SystemPromptService {
  section(section: PromptSection): () => void;
  context(context: PromptContext): () => void;
  getSectionOrder?(name: string): number;
  getContextOrder?(name: string): number;
}

// --- Credentials Service ---
export interface ResolvedCredential {
  readonly value: string;
  readonly source: string;
}

export interface CredentialInfo {
  readonly configured: boolean;
  readonly source?: string;
  readonly writable: boolean;
  readonly masked?: string;
}

export interface CredentialsService {
  resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined>;
  describe(ref: CredentialRef): Promise<CredentialInfo>;
  set(ref: CredentialRef, value: string): Promise<void>;
  unset(ref: CredentialRef): Promise<void>;
}

// --- Storage Domain Service ---
export interface DomainTableSpec<K extends string = string, V = unknown> {
  readonly valueSchema: ZodType<V>;
  readonly __key?: K;
}

export interface DomainSpec {
  readonly name: string;
  readonly version: number;
  readonly layout?: 'single' | 'per-record';
  readonly invalidRecords?: 'backup-and-skip';
  readonly global?: {
    readonly schema: ZodType<unknown>;
    readonly initial: unknown;
  };
  readonly tables: Record<string, DomainTableSpec>;
}

export interface KvTable<K extends string, V> {
  get(key: K): V | undefined;
  entries(): IterableIterator<[K, V]>;
  keys(): IterableIterator<K>;
  readonly size: number;
  put(key: K, value: V): Promise<void>;
  delete(key: K): Promise<boolean>;
  deleteMany(keys: readonly K[]): Promise<number>;
  update(key: K, fn: (current: V) => V): Promise<V>;
}

export interface DomainHandle {
  readonly name: string;
  readonly global: {
    get(): unknown;
    set(value: unknown): Promise<void>;
  };
  table<K extends string = string, V = unknown>(name: string): KvTable<K, V>;
  close(): Promise<void>;
}

export interface StorageDomainService {
  open(spec: DomainSpec): Promise<DomainHandle>;
  get(name: string): DomainHandle | undefined;
}

// --- TokenMeter & Compaction Services ---
export interface ContextPressureProjection {
  readonly pressureTokens?: number;
  readonly projectedTokens?: number;
  readonly contextWindow?: number;
}

export interface TokenMeterService {
  contextPressure(session: DshSession): ContextPressureProjection;
}

export interface CompactionAgentContext {
  readonly session: DshSession;
  readonly options: {
    readonly provider?: string;
    readonly model?: string;
  };
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export interface CompactionResult {
  readonly compactionId: string;
  readonly shadowedTokenCount: number;
}

export interface CompactionService {
  compactNow(agent: CompactionAgentContext, signal: AbortSignal): Promise<CompactionResult | null>;
}

// --- Commands Service ---
export interface CommandInvocation {
  readonly commandId: string;
  readonly agent: DshAgent;
  readonly rawInput: string;
  readonly signal: AbortSignal;
}

export type CommandResult =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string };

export interface CommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly input?: { readonly hint: string };
  readonly handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>;
}

export interface CommandsService {
  register(definition: CommandDefinition): () => void;
}

// --- WebServer Service ---
export interface WebRoute {
  readonly kind: 'exact' | 'prefix';
  readonly path: string;
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

export interface WebServerService {
  getOrigin(): string;
  register(route: WebRoute): () => void;
}

// --- Connection Service (DSH shared /api Fetch transport for Web & Electron) ---
export type ConnectionFetchMethod = 'GET' | 'HEAD' | 'POST';

export interface ConnectionFetchRoute {
  readonly path: string;
  readonly methods: readonly ConnectionFetchMethod[];
  readonly requestBody: 'buffered' | 'streaming';
  readonly fetch: (request: Request) => Promise<Response>;
}

export interface HostConnectionService {
  readonly fetch: {
    register(route: ConnectionFetchRoute): () => Promise<void>;
  };
}

// --- Host Cordis Context ---
export interface HostContext {
  readonly agents?: AgentsService;
  readonly sessionController?: SessionControllerService;
  readonly tools?: ToolsService;
  readonly systemPrompt?: SystemPromptService;
  readonly credentials?: CredentialsService;
  readonly storageDomain?: StorageDomainService;
  readonly tokenMeter?: TokenMeterService;
  readonly compaction?: CompactionService;
  readonly commands?: CommandsService;
  readonly webServer?: WebServerService;
  readonly connection?: HostConnectionService;
  get<T = unknown>(name: string): T | undefined;
  on(event: string, listener: (...args: any[]) => unknown): () => void;
  effect(callback: () => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>, label?: string): () => void;
}

// --- Client Cordis Context ---
export interface ClientSlotRegistration {
  readonly name: string;
  readonly id?: string;
  readonly key?: string;
  readonly order?: number;
  readonly label?: string | (() => string);
  readonly inject?: (...args: any[]) => Record<string, unknown>;
}

export interface ClientSlotsService {
  register(registration: ClientSlotRegistration, component: any): () => void;
  inject(slotName: string, callback: () => () => void): () => void;
}

export interface ClientLayoutService {
  selectPanel(panelId: string | null): void;
}

export interface ClientUiWorkspaceService {
  openSession(target: { readonly kind: 'session'; readonly sessionId: SessionId }): void;
}

export interface ClientContext {
  readonly slots?: ClientSlotsService;
  readonly layout?: ClientLayoutService;
  readonly uiWorkspace?: ClientUiWorkspaceService;
  get<T = unknown>(name: string): T | undefined;
  effect(callback: () => void | (() => void)): () => void;
}

/**
 * Safely read a Cordis service via `ctx.get(name)` first so Cordis 4's strict
 * uninjected-property guard never throws, with a guarded fallback for plain mocks.
 */
export function getService<T>(
  ctx: { readonly get?: <S = unknown>(name: string) => S | undefined } | undefined,
  name: string,
): T | undefined {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') {
    const val = ctx.get<T>(name);
    if (val !== undefined) return val;
  }
  try {
    return (ctx as Record<string, unknown>)[name] as T | undefined;
  } catch {
    return undefined;
  }
}
