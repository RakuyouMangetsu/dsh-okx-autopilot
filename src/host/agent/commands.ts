import type { SafeStopResult } from '../../shared/protocol.js';
import { getService, type CommandResult, type CommandsService, type HostContext } from '../../shared/dsh-contracts.js';
import type { AdaptiveHeartbeat } from '../engine/heartbeat.js';
import type { OkxStateMirror } from '../okx/state-mirror.js';
import type { AutopilotStore } from '../store.js';
import type { MasterSessionGuard } from './session-guard.js';

// ============================================================================
// Human Slash Command: /autopilot <status|pause|resume|now|stop|bind>
// ============================================================================

export interface AutopilotCommandDeps {
  readonly store: AutopilotStore;
  readonly mirror: OkxStateMirror;
  readonly guard: MasterSessionGuard;
  readonly heartbeat: AdaptiveHeartbeat;
  readonly onPauseChanged: (paused: boolean) => Promise<void>;
  readonly onSafeStop: () => Promise<SafeStopResult>;
}

export function registerAutopilotCommands(
  ctx: HostContext,
  deps: AutopilotCommandDeps,
): () => void {
  const commands = getService<CommandsService>(ctx, 'commands');
  if (!commands) {
    return () => {};
  }

  return commands.register({
    name: 'autopilot',
    description: '控制 OKX Autopilot 自动巡检与事件触发（status | pause | resume | now | stop | bind）',
    input: { hint: 'status | pause | resume | now | stop | bind' },
    handler: async (inv): Promise<CommandResult> => {
      const sub = inv.rawInput.trim().toLowerCase().split(/\s+/)[0] || 'status';

      if (sub === 'pause') {
        await deps.onPauseChanged(true);
        return { kind: 'success', text: '⏸️ OKX Autopilot 自动唤醒与事件触发投递已暂停（实盘只读监控仍保持连接）。' };
      }

      if (sub === 'resume') {
        await deps.onPauseChanged(false);
        return { kind: 'success', text: '▶️ OKX Autopilot 自动唤醒与事件触发投递已恢复。' };
      }

      if (sub === 'stop') {
        const res = await deps.onSafeStop();
        return { kind: 'success', text: `🛑 ${res.message}` };
      }

      if (sub === 'now') {
        const res = await deps.heartbeat.triggerNow();
        return res.delivered
          ? { kind: 'success', text: `⚡ ${res.message}` }
          : { kind: 'error', text: res.message };
      }

      if (sub === 'bind') {
        await deps.guard.bindMasterSession(inv.agent.id);
        deps.heartbeat.reschedule();
        return {
          kind: 'success',
          text: `✅ 已将当前会话 (${inv.agent.id}) 绑定为全局唯一 OKX 主交易 Session。`,
        };
      }

      if (sub === 'status') {
        const cfg = deps.store.getConfig();
        const hb = deps.heartbeat.getStatus();
        const master = deps.guard.getMasterAgentStatusView();
        const okx = deps.mirror.getSnapshot();
        const activeWatches = deps.store.listWatches().filter((w) => w.enabled).length;
        const wsSummary = okx.channels.map((c) => `${c.channel}=${c.state}`).join(', ');
        return {
          kind: 'success',
          text: [
            `[OKX Autopilot 状态]`,
            `- 环境: ${okx.environment.toUpperCase()} | 自动唤醒: ${cfg.paused ? '已暂停' : '运行中'}`,
            `- 主交易 Session: ${master.sessionId ?? '未绑定'} (${master.state}, 子Agent: ${master.activeSubagentCount})`,
            `- 巡检间隔: ${hb.currentIntervalSec}s (允许 ${hb.minIntervalSec}s~${hb.maxIntervalSec}s)`,
            `- 只读 WS: ${wsSummary}`,
            `- 实盘镜像: 持仓 ${okx.positions.length} (未完全保护 ${okx.unprotectedPositionsCount}) | 挂单 ${okx.openOrders.length} | 算法单 ${okx.algoOrders.length} | 活跃事件触发 ${activeWatches}`,
          ].join('\n'),
        };
      }

      return {
        kind: 'error',
        text: `未知子命令 "${sub}"。支持: /autopilot status | pause | resume | now | stop | bind`,
      };
    },
  });
}
