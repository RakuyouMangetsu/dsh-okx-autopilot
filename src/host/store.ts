import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { HostContext } from '../shared/dsh-contracts.js';
import {
  AutopilotConfigSchema,
  CompactionStateSchema,
  DEFAULT_AUTOPILOT_CONFIG,
  TimelineEntrySchema,
  WatchRuleSchema,
  type AutopilotConfig,
  type CompactionState,
  type TimelineEntry,
  type WatchRule,
} from '../shared/types.js';

const MAX_TIMELINE_ENTRIES = 300;

export function getDefaultStateFilePath(): string {
  return join(homedir(), '.okx-autopilot', 'state.json');
}

const GlobalRecordSchema = z.object({
  config: AutopilotConfigSchema,
  compaction: CompactionStateSchema,
});

type GlobalRecord = z.infer<typeof GlobalRecordSchema>;

export function createInitialCompactionState(config: AutopilotConfig): CompactionState {
  return {
    phase: 'normal',
    pressureTokens: null,
    contextWindow: null,
    pressureRatio: null,
    warnThreshold: config.compactionWarnRatio,
    criticalThreshold: config.compactionCriticalRatio,
    delayedUntilMs: null,
    delayReason: null,
    delayCount: 0,
    lastCompactedAtMs: null,
    lastError: null,
  };
}

function createInitialGlobal(): GlobalRecord {
  const config: AutopilotConfig = {
    ...DEFAULT_AUTOPILOT_CONFIG,
    watchedInstruments: [...DEFAULT_AUTOPILOT_CONFIG.watchedInstruments],
  };
  return {
    config,
    compaction: createInitialCompactionState(config),
  };
}

/**
 * Forward-compatible, field-by-field config merge so plugin upgrades that add
 * new fields NEVER overwrite or reset an existing user configuration file.
 */
function mergeConfigSafely(raw: unknown): AutopilotConfig {
  const base: AutopilotConfig = {
    ...DEFAULT_AUTOPILOT_CONFIG,
    watchedInstruments: [...DEFAULT_AUTOPILOT_CONFIG.watchedInstruments],
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }

  const obj = raw as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...base };

  // Copy every valid field individually so one unknown/stale field never discards the rest
  const shape = AutopilotConfigSchema.shape;
  for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
    if (!(key in obj)) continue;
    const fieldResult = shape[key].safeParse(obj[key]);
    if (fieldResult.success) {
      merged[key] = fieldResult.data;
    }
  }

  const minSec = Number(merged.minIntervalSec ?? base.minIntervalSec);
  const maxSec = Math.max(minSec, Number(merged.maxIntervalSec ?? base.maxIntervalSec));
  merged.minIntervalSec = minSec;
  merged.maxIntervalSec = maxSec;
  merged.defaultIntervalSec = clamp(Number(merged.defaultIntervalSec ?? base.defaultIntervalSec), minSec, maxSec);
  merged.currentIntervalSec = clamp(Number(merged.currentIntervalSec ?? base.currentIntervalSec), minSec, maxSec);

  const parsed = AutopilotConfigSchema.safeParse(merged);
  return parsed.success ? parsed.data : base;
}

function mergeCompactionSafely(raw: unknown, config: AutopilotConfig): CompactionState {
  const base = createInitialCompactionState(config);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return base;
  }
  const obj = raw as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...base };
  const shape = CompactionStateSchema.shape;
  for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
    if (!(key in obj)) continue;
    const res = shape[key].safeParse(obj[key]);
    if (res.success) {
      merged[key] = res.data;
    }
  }
  merged.warnThreshold = config.compactionWarnRatio;
  merged.criticalThreshold = config.compactionCriticalRatio;
  const parsed = CompactionStateSchema.safeParse(merged);
  return parsed.success ? parsed.data : base;
}

export interface AutopilotStoreOptions {
  /**
   * Explicit JSON file path for durability.
   * - Omit / undefined: defaults to `~/.okx-autopilot/state.json` (survives plugin upgrades/reinstalls).
   * - Pass `null`: pure in-memory mode (used by unit tests).
   */
  readonly persistFilePath?: string | null;
}

/**
 * Upgrade-safe durable store backed by a single transparent user-owned JSON file
 * (`~/.okx-autopilot/state.json`).
 *
 * Safety guarantees:
 * - Never overwrites an existing config file on plugin upgrade or reload.
 * - Merges new schema fields forward-compatibly while preserving every user setting.
 * - If an existing file has a JSON syntax error, creates a backup and refuses to clobber it.
 * - Uses atomic temp-file + rename writes to prevent partial/corrupted files.
 */
export class AutopilotStore {
  private memGlobal: GlobalRecord = createInitialGlobal();
  private memWatches = new Map<string, WatchRule>();
  private memTimeline = new Map<string, TimelineEntry>();

  private readonly stateFilePath: string | null;
  private writeBlockedDueToCorruptFile = false;
  private listeners = new Set<() => void>();

  constructor(options: AutopilotStoreOptions = {}) {
    this.stateFilePath =
      options.persistFilePath === undefined ? getDefaultStateFilePath() : options.persistFilePath;
  }

  getStateFilePath(): string | null {
    return this.stateFilePath;
  }

  async open(_ctx?: HostContext): Promise<void> {
    if (!this.stateFilePath) {
      return;
    }
    this.loadFromDisk();
  }

  async close(): Promise<void> {
    this.listeners.clear();
  }

  private loadFromDisk(): void {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) {
      return;
    }

    let rawText: string;
    try {
      rawText = readFileSync(this.stateFilePath, 'utf8');
    } catch {
      return;
    }

    let raw: {
      global?: { config?: unknown; compaction?: unknown };
      config?: unknown;
      compaction?: unknown;
      watches?: unknown[];
      timeline?: unknown[];
    };
    try {
      raw = JSON.parse(rawText) as typeof raw;
    } catch {
      // Never clobber a user-edited file that has a syntax error — back it up and freeze writes
      this.writeBlockedDueToCorruptFile = true;
      try {
        copyFileSync(this.stateFilePath, `${this.stateFilePath}.corrupt.${Date.now()}.bak`);
      } catch {
        // Best-effort backup
      }
      return;
    }

    const rawConfig = raw.global?.config ?? raw.config;
    const rawCompaction = raw.global?.compaction ?? raw.compaction;
    const config = mergeConfigSafely(rawConfig);
    const compaction = mergeCompactionSafely(rawCompaction, config);

    this.memGlobal = { config, compaction };
    this.memWatches.clear();
    this.memTimeline.clear();

    if (Array.isArray(raw.watches)) {
      for (const item of raw.watches) {
        const w = WatchRuleSchema.safeParse(item);
        if (w.success) this.memWatches.set(w.data.id, w.data);
      }
    }
    if (Array.isArray(raw.timeline)) {
      for (const item of raw.timeline) {
        const t = TimelineEntrySchema.safeParse(item);
        if (t.success) this.memTimeline.set(t.data.id, t.data);
      }
    }
  }

  private persistToDisk(): void {
    if (!this.stateFilePath || this.writeBlockedDueToCorruptFile) {
      return;
    }
    try {
      mkdirSync(dirname(this.stateFilePath), { recursive: true });
      const payload = {
        schemaVersion: 1,
        global: this.memGlobal,
        watches: Array.from(this.memWatches.values()),
        timeline: Array.from(this.memTimeline.values()),
      };
      const tmpPath = `${this.stateFilePath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      renameSync(tmpPath, this.stateFilePath);
    } catch {
      // Best-effort persistence
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  // --- Config ---
  getConfig(): AutopilotConfig {
    return this.memGlobal.config;
  }

  async updateConfig(patch: Partial<AutopilotConfig>): Promise<AutopilotConfig> {
    const current = this.memGlobal.config;
    const nextMin = patch.minIntervalSec ?? current.minIntervalSec;
    const nextMax = Math.max(nextMin, patch.maxIntervalSec ?? current.maxIntervalSec);
    const nextDefault = clamp(patch.defaultIntervalSec ?? current.defaultIntervalSec, nextMin, nextMax);

    // If user updated defaultIntervalSec without passing currentIntervalSec, apply the new interval immediately
    const defaultChanged =
      patch.defaultIntervalSec !== undefined && nextDefault !== current.defaultIntervalSec;
    const effectiveCurrentInput =
      patch.currentIntervalSec !== undefined
        ? patch.currentIntervalSec
        : defaultChanged
          ? nextDefault
          : current.currentIntervalSec;
    const nextCurrent = clamp(effectiveCurrentInput, nextMin, nextMax);

    const nextWarn = patch.compactionWarnRatio ?? current.compactionWarnRatio;
    const nextCritical = Math.max(nextWarn + 0.05, patch.compactionCriticalRatio ?? current.compactionCriticalRatio);

    const nextConfig: AutopilotConfig = AutopilotConfigSchema.parse({
      ...current,
      ...patch,
      minIntervalSec: nextMin,
      maxIntervalSec: nextMax,
      defaultIntervalSec: nextDefault,
      currentIntervalSec: nextCurrent,
      ...(defaultChanged && patch.lastIntervalSource === undefined
        ? {
            lastIntervalSource: 'human' as const,
            lastIntervalReason: 'Updated default interval from control panel',
          }
        : {}),
      compactionWarnRatio: nextWarn,
      compactionCriticalRatio: Math.min(0.98, nextCritical),
    });

    const nextCompaction: CompactionState = {
      ...this.memGlobal.compaction,
      warnThreshold: nextConfig.compactionWarnRatio,
      criticalThreshold: nextConfig.compactionCriticalRatio,
    };

    this.memGlobal = { config: nextConfig, compaction: nextCompaction };
    this.persistToDisk();
    this.emitChange();
    return nextConfig;
  }

  // --- Compaction State ---
  getCompactionState(): CompactionState {
    return this.memGlobal.compaction;
  }

  async updateCompactionState(patch: Partial<CompactionState>): Promise<CompactionState> {
    const next = CompactionStateSchema.parse({
      ...this.memGlobal.compaction,
      ...patch,
    });
    this.memGlobal = {
      ...this.memGlobal,
      compaction: next,
    };
    this.persistToDisk();
    this.emitChange();
    return next;
  }

  // --- Watch Rules ---
  listWatches(): WatchRule[] {
    return Array.from(this.memWatches.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  getWatch(id: string): WatchRule | undefined {
    return this.memWatches.get(id);
  }

  async putWatch(rule: WatchRule): Promise<WatchRule> {
    const parsed = WatchRuleSchema.parse(rule);
    this.memWatches.set(parsed.id, parsed);
    this.persistToDisk();
    this.emitChange();
    return parsed;
  }

  async deleteWatch(id: string): Promise<boolean> {
    const existed = this.memWatches.delete(id);
    if (existed) {
      this.persistToDisk();
      this.emitChange();
    }
    return existed;
  }

  // --- Timeline ---
  listTimeline(limit = 100): TimelineEntry[] {
    return Array.from(this.memTimeline.values())
      .sort((a, b) => b.timestampMs - a.timestampMs)
      .slice(0, limit);
  }

  async appendTimeline(entry: TimelineEntry): Promise<TimelineEntry> {
    const parsed = TimelineEntrySchema.parse(entry);
    this.memTimeline.set(parsed.id, parsed);

    if (this.memTimeline.size > MAX_TIMELINE_ENTRIES) {
      const sorted = Array.from(this.memTimeline.values()).sort((a, b) => b.timestampMs - a.timestampMs);
      const toDelete = sorted.slice(MAX_TIMELINE_ENTRIES).map((e) => e.id);
      for (const id of toDelete) {
        this.memTimeline.delete(id);
      }
    }

    this.persistToDisk();
    this.emitChange();
    return parsed;
  }
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}
