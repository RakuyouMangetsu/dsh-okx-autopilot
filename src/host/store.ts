import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { getService, type DomainHandle, type HostContext, type KvTable, type StorageDomainService } from '../shared/dsh-contracts.js';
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

const DOMAIN_NAME = 'okx-autopilot';
const MAX_TIMELINE_ENTRIES = 300;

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
  const config = { ...DEFAULT_AUTOPILOT_CONFIG, watchedInstruments: [...DEFAULT_AUTOPILOT_CONFIG.watchedInstruments] };
  return {
    config,
    compaction: createInitialCompactionState(config),
  };
}

/**
 * Durable store backed by DSH `ctx.storageDomain` with an automatic
 * in-memory fallback when running in standalone/unit-test environments.
 */
export class AutopilotStore {
  private domain: DomainHandle | null = null;
  private watchTable: KvTable<string, WatchRule> | null = null;
  private timelineTable: KvTable<string, TimelineEntry> | null = null;

  private memGlobal: GlobalRecord = createInitialGlobal();
  private memWatches = new Map<string, WatchRule>();
  private memTimeline = new Map<string, TimelineEntry>();
  private fallbackFilePath: string | null = null;

  private listeners = new Set<() => void>();

  async open(ctx: HostContext): Promise<void> {
    const storageDomain = getService<StorageDomainService>(ctx, 'storageDomain');
    if (storageDomain) {
      try {
        const initial = createInitialGlobal();
        this.domain = await storageDomain.open({
          name: DOMAIN_NAME,
          version: 1,
          layout: 'per-record',
          invalidRecords: 'backup-and-skip',
          global: {
            schema: GlobalRecordSchema,
            initial,
          },
          tables: {
            watches: { valueSchema: WatchRuleSchema },
            timeline: { valueSchema: TimelineEntrySchema },
          },
        });

        this.watchTable = this.domain.table<string, WatchRule>('watches');
        this.timelineTable = this.domain.table<string, TimelineEntry>('timeline');

        const loadedGlobal = this.domain.global.get() as GlobalRecord | undefined;
        if (loadedGlobal) {
          this.memGlobal = loadedGlobal;
        }
        for (const [k, v] of this.watchTable.entries()) {
          this.memWatches.set(k, v);
        }
        for (const [k, v] of this.timelineTable.entries()) {
          this.memTimeline.set(k, v);
        }
        return;
      } catch {
        // Gracefully fall back to local JSON durability if host storageDomain rejects schema version
        this.domain = null;
        this.watchTable = null;
        this.timelineTable = null;
      }
    }

    // Only enable local file persistence when running inside a real DSH host (storageDomain present)
    if (storageDomain) {
      this.fallbackFilePath = join(homedir(), '.okx-autopilot', 'state.json');
      this.loadFallbackFile();
    }
  }

  private loadFallbackFile(): void {
    if (!this.fallbackFilePath || !existsSync(this.fallbackFilePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.fallbackFilePath, 'utf8')) as {
        global?: unknown;
        watches?: unknown[];
        timeline?: unknown[];
      };
      const parsedGlobal = GlobalRecordSchema.safeParse(raw.global);
      if (parsedGlobal.success) {
        this.memGlobal = parsedGlobal.data;
      }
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
    } catch {
      // Ignore corrupt fallback file
    }
  }

  private persistFallbackFile(): void {
    if (!this.fallbackFilePath) return;
    try {
      mkdirSync(dirname(this.fallbackFilePath), { recursive: true });
      const payload = {
        global: this.memGlobal,
        watches: Array.from(this.memWatches.values()),
        timeline: Array.from(this.memTimeline.values()),
      };
      writeFileSync(this.fallbackFilePath, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // Best-effort local persistence
    }
  }

  async close(): Promise<void> {
    if (this.domain) {
      await this.domain.close();
      this.domain = null;
      this.watchTable = null;
      this.timelineTable = null;
    }
    this.listeners.clear();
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
    const nextCurrent = clamp(patch.currentIntervalSec ?? current.currentIntervalSec, nextMin, nextMax);
    const nextWarn = patch.compactionWarnRatio ?? current.compactionWarnRatio;
    const nextCritical = Math.max(nextWarn + 0.05, patch.compactionCriticalRatio ?? current.compactionCriticalRatio);

    const nextConfig: AutopilotConfig = AutopilotConfigSchema.parse({
      ...current,
      ...patch,
      minIntervalSec: nextMin,
      maxIntervalSec: nextMax,
      defaultIntervalSec: nextDefault,
      currentIntervalSec: nextCurrent,
      compactionWarnRatio: nextWarn,
      compactionCriticalRatio: Math.min(0.98, nextCritical),
    });

    const nextCompaction: CompactionState = {
      ...this.memGlobal.compaction,
      warnThreshold: nextConfig.compactionWarnRatio,
      criticalThreshold: nextConfig.compactionCriticalRatio,
    };

    this.memGlobal = { config: nextConfig, compaction: nextCompaction };
    if (this.domain) {
      await this.domain.global.set(this.memGlobal);
    } else {
      this.persistFallbackFile();
    }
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
    if (this.domain) {
      await this.domain.global.set(this.memGlobal);
    } else {
      this.persistFallbackFile();
    }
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
    if (this.watchTable) {
      await this.watchTable.put(parsed.id, parsed);
    } else {
      this.persistFallbackFile();
    }
    this.emitChange();
    return parsed;
  }

  async deleteWatch(id: string): Promise<boolean> {
    const existed = this.memWatches.delete(id);
    if (this.watchTable) {
      await this.watchTable.delete(id);
    } else if (existed) {
      this.persistFallbackFile();
    }
    if (existed) {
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
    if (this.timelineTable) {
      await this.timelineTable.put(parsed.id, parsed);
    }

    // Prune oldest entries beyond cap
    if (this.memTimeline.size > MAX_TIMELINE_ENTRIES) {
      const sorted = Array.from(this.memTimeline.values()).sort((a, b) => b.timestampMs - a.timestampMs);
      const toDelete = sorted.slice(MAX_TIMELINE_ENTRIES).map((e) => e.id);
      for (const id of toDelete) {
        this.memTimeline.delete(id);
      }
      if (this.timelineTable && toDelete.length > 0) {
        await this.timelineTable.deleteMany(toDelete);
      }
    }

    if (!this.timelineTable) {
      this.persistFallbackFile();
    }
    this.emitChange();
    return parsed;
  }
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}
