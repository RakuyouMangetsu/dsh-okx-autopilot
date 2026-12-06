import { z } from 'zod';
import { getService, type ContentBlock, type HostContext, type ToolDefinition, type ToolsService } from '../../shared/dsh-contracts.js';
import {
  WatchCategorySchema,
  WatchConditionSchema,
  WatchPrioritySchema,
  WatchRepeatModeSchema,
} from '../../shared/types.js';
import type { CompactionCoordinator } from '../engine/compaction.js';
import type { AdaptiveHeartbeat } from '../engine/heartbeat.js';
import type { ConditionWatcher } from '../engine/watcher.js';
import type { MasterSessionGuard } from './session-guard.js';

// ============================================================================
// Master Trading Agent Exclusive Tools
// Only activated when `guard.isMasterAgent(agent)` is true.
// ============================================================================

function toLosslessJson<T>(value: T): T {
  if (value === undefined) return null as unknown as T;
  return JSON.parse(JSON.stringify(value)) as T;
}

function renderJsonText(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(toLosslessJson(value), null, 2) }];
}

const SetIntervalArgsSchema = z.object({
  intervalSeconds: z.number().int().positive(),
  reason: z.string().min(1).max(300),
});

const WatchAddArgsSchema = z.object({
  category: WatchCategorySchema,
  condition: WatchConditionSchema,
  priority: WatchPrioritySchema.default('normal'),
  repeatMode: WatchRepeatModeSchema.default('once'),
  cooldownSeconds: z.number().int().min(1).max(86400).optional(),
  expiresAtMs: z.number().int().positive().optional(),
  note: z.string().min(1).max(1000),
});

const WatchUpdateArgsSchema = z.object({
  watchId: z.string().min(1),
  condition: WatchConditionSchema.optional(),
  priority: WatchPrioritySchema.optional(),
  repeatMode: WatchRepeatModeSchema.optional(),
  cooldownSeconds: z.number().int().min(1).max(86400).optional(),
  expiresAtMs: z.number().int().positive().nullable().optional(),
  note: z.string().min(1).max(1000).optional(),
  enabled: z.boolean().optional(),
});

const WatchRemoveArgsSchema = z.object({
  watchId: z.string().min(1),
  reason: z.string().optional(),
});

const WatchListArgsSchema = z.object({
  enabledOnly: z.boolean().optional(),
  category: WatchCategorySchema.optional(),
});

const PlanCompactionArgsSchema = z.object({
  action: z.enum(['compact_after_turn', 'delay']),
  delaySeconds: z.number().int().min(60).max(7200).optional(),
  tpSlVerified: z.boolean().optional(),
  allowUnprotected: z.boolean().optional(),
  reason: z.string().max(300).optional(),
});

export interface AutopilotToolsDeps {
  readonly guard: MasterSessionGuard;
  readonly heartbeat: AdaptiveHeartbeat;
  readonly watcher: ConditionWatcher;
  readonly compaction: CompactionCoordinator;
}

export function registerMasterAutopilotTools(
  ctx: HostContext,
  deps: AutopilotToolsDeps,
): () => void {
  const toolsSvc = getService<ToolsService>(ctx, 'tools');
  if (!toolsSvc) {
    return () => {};
  }

  const masterOnly = {
    when: ({ agent }: { readonly agent: { readonly id: string } }) =>
      deps.guard.isMasterAgent(agent),
  };

  const definitions: ToolDefinition[] = [
    {
      name: 'autopilot_set_interval',
      description:
        'Adjust the periodic market check heartbeat interval (seconds). Must stay within the user-configured [minIntervalSec, maxIntervalSec] range.',
      parameters: {
        type: 'object',
        properties: {
          intervalSeconds: {
            type: 'integer',
            description: 'Desired check interval in seconds (must stay within configured min/max bounds).',
          },
          reason: {
            type: 'string',
            description: 'Short rationale for speeding up or slowing down market checks.',
          },
        },
        required: ['intervalSeconds', 'reason'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: renderJsonText,
      },
      execute: async (rawArgs) => {
        const args = SetIntervalArgsSchema.parse(rawArgs);
        return toLosslessJson(await deps.heartbeat.setIntervalByAgent(args.intervalSeconds, args.reason));
      },
    },
    {
      name: 'autopilot_watch_add',
      description:
        'Create a zero-token real-time watch/alert rule backed by OKX read-only WebSockets (price, order/algo status, position PnL/liquidation/size, account margin/drawdown, or scheduled reminder). Wakes agent when idle; injects steer (urgent) or queue (normal) when running.',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['price', 'order', 'position', 'account', 'schedule'],
          },
          condition: {
            type: 'object',
            description:
              'Condition payload with `kind`: price_gte | price_lte | price_breakout_range | pct_change_window | order_status | position_upl_threshold | position_liq_distance | position_size_change | account_mgn_ratio | account_equity_drawdown | scheduled_reminder.',
          },
          priority: {
            type: 'string',
            enum: ['urgent', 'normal'],
            description: 'urgent uses steer when agent is busy; normal uses queue.',
          },
          repeatMode: {
            type: 'string',
            enum: ['once', 'cooldown'],
          },
          cooldownSeconds: {
            type: 'integer',
            description: 'Required when repeatMode=cooldown.',
          },
          expiresAtMs: {
            type: 'integer',
            description: 'Optional Unix ms expiration timestamp.',
          },
          note: {
            type: 'string',
            description: 'Context and action plan left for your future self upon trigger.',
          },
        },
        required: ['category', 'condition', 'note'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: renderJsonText,
      },
      execute: async (rawArgs) => {
        const args = WatchAddArgsSchema.parse(rawArgs);
        return toLosslessJson(await deps.watcher.addWatch(args, 'agent'));
      },
    },
    {
      name: 'autopilot_watch_update',
      description: 'Update an existing watch/alert rule by watchId.',
      parameters: {
        type: 'object',
        properties: {
          watchId: { type: 'string' },
          condition: { type: 'object' },
          priority: { type: 'string', enum: ['urgent', 'normal'] },
          repeatMode: { type: 'string', enum: ['once', 'cooldown'] },
          cooldownSeconds: { type: 'integer' },
          expiresAtMs: { type: ['integer', 'null'] },
          note: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['watchId'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: renderJsonText,
      },
      execute: async (rawArgs) => {
        const { watchId, ...patch } = WatchUpdateArgsSchema.parse(rawArgs);
        const updated = await deps.watcher.updateWatch(watchId, patch);
        if (!updated) {
          return toLosslessJson({ ok: false, error: `Watch rule ${watchId} not found.` });
        }
        return toLosslessJson({ ok: true, watch: updated });
      },
    },
    {
      name: 'autopilot_watch_remove',
      description: 'Remove/cancel a watch rule by watchId.',
      parameters: {
        type: 'object',
        properties: {
          watchId: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['watchId'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: renderJsonText,
      },
      execute: async (rawArgs) => {
        const args = WatchRemoveArgsSchema.parse(rawArgs);
        const deleted = await deps.watcher.removeWatch(args.watchId);
        return toLosslessJson({ watchId: args.watchId, deleted });
      },
    },
    {
      name: 'autopilot_watch_list',
      description: 'List currently configured watch/alert rules.',
      parameters: {
        type: 'object',
        properties: {
          enabledOnly: { type: 'boolean' },
          category: {
            type: 'string',
            enum: ['price', 'order', 'position', 'account', 'schedule'],
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: renderJsonText,
      },
      isConcurrencySafe: () => true,
      execute: async (rawArgs) => {
        const args = WatchListArgsSchema.parse(rawArgs ?? {});
        const items = deps.watcher.listWatches(args);
        return toLosslessJson({ total: items.length, items });
      },
    },
    {
      name: 'autopilot_plan_compaction',
      description:
        'Respond to a context-compaction threshold prompt or schedule safe compaction. Choose `compact_after_turn` (only AFTER verifying TP/SL orders on all positions and updating trading-journal.md) or `delay` (defer by 60~7200s; a pre-compaction TP/SL check wakeup will fire before compacting).',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['compact_after_turn', 'delay'],
          },
          delaySeconds: {
            type: 'integer',
            description: 'Delay duration in seconds (60..7200) when action=delay.',
          },
          tpSlVerified: {
            type: 'boolean',
            description: 'Must be true for compact_after_turn after verifying TP/SL orders.',
          },
          allowUnprotected: {
            type: 'boolean',
            description: 'Explicitly acknowledge unprotected positions if intentional.',
          },
          reason: {
            type: 'string',
            description: 'Reason for delaying or compacting now.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: renderJsonText,
      },
      execute: async (rawArgs) => {
        const args = PlanCompactionArgsSchema.parse(rawArgs);
        return toLosslessJson(await deps.compaction.planByAgent(args));
      },
    },
  ];

  const disposers = definitions.map((def) => toolsSvc.register(def, masterOnly));
  return () => {
    for (const dispose of disposers) {
      dispose();
    }
  };
}
