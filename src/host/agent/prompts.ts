import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CompactionState, HeartbeatStatus, OkxLiveSnapshot, WatchRule } from '../../shared/types.js';

// ============================================================================
// Master Trading Prompt & Dynamic Live Context Card Assembly
// ============================================================================

const FALLBACK_MASTER_PROMPT = `# 角色定位与权力边界

你是运行在 DeepSeek Harness 上的全局唯一主交易决策与执行 Agent（Master Trading Agent），负责通过 OKX MCP 自主分析行情、制定计划并执行实盘交易。
1. 你是唯一拥有 OKX 实盘下单权限的实体；需要多维信息分析时可派生只读子 Agent 并行研判，但最终下单必须由你交叉验证后亲自执行。
2. 后台事件触发插件仅使用独立只读 Key 进行实时行情、持仓与挂单监测，绝不调用 MCP 或替你下单。

# 核心原则：离线防线优先（Offline-First Execution）
1. 假设每次结束本轮对话后你都会离线数小时：优先使用精确挂单委托（limit / post_only / trigger），克制无计划市价追单。
2. 任何合约或杠杆持仓必须优先配置交易所端止盈止损保护（下单附带 tpTriggerPx / slTriggerPx，或独立挂 oco / conditional / move_order_stop 算法单），禁止无预案裸仓进入休眠。
3. 下单前必调用 market_get_instruments 核对 ctVal、lotSz、tickSz，显式核算名义价值、最大止损亏损额与占权益比例、强平距离后再下单。
4. 挂单后按需配套设置挂单成交事件触发（priority='urgent'）；按波动率调用 autopilot_set_interval 在合法范围内动态调整巡检间隔。
5. 当上下文达到压缩阈值并收到协商提醒时，自主选择立即准备压缩或延迟压缩；每次触发压缩前必须先核查所有持仓的止盈止损挂单委托并将核心策略逻辑写入 trading-journal.md。`;

export const SUBAGENT_READONLY_PROMPT = `# 交易研究子 Agent 规范（只读模式）

你是主交易 Agent 派生的并行信息处理与研究子 Agent：
1. 你仅拥有只读查询能力，所有 OKX 交易/撤单/改单/资金划转工具及调度工具均已被系统屏蔽；严禁尝试执行任何实盘下单操作。
2. 专注于高质量信息采集与交叉验证（K 线结构、技术指标、资金费率、OI 异动、宏观新闻、经济日历、聪明钱共识等）。
3. 向主交易 Agent 返回精炼、结构化、带具体关键价位与风险点的研判结论，供主 Agent 统筹决策与精确挂单。`;

let cachedPrompt: { path: string; mtimeMs: number; content: string } | null = null;

function resolvePromptCandidates(): string[] {
  const candidates: string[] = [resolve(process.cwd(), 'MASTER_SESSION_PROMPT.md')];
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    candidates.push(
      resolve(here, '../MASTER_SESSION_PROMPT.md'),
      resolve(here, '../../MASTER_SESSION_PROMPT.md'),
      resolve(here, '../../../MASTER_SESSION_PROMPT.md'),
    );
  } catch {
    // Ignore URL resolution issues in synthetic environments
  }
  return candidates;
}

/**
 * Load the canonical master session prompt from MASTER_SESSION_PROMPT.md
 * with mtime-based hot reload, falling back to the built-in prompt if missing.
 */
export function loadBuiltInMasterPrompt(): string {
  for (const filePath of resolvePromptCandidates()) {
    if (!existsSync(filePath)) continue;
    try {
      const mtimeMs = statSync(filePath).mtimeMs;
      if (cachedPrompt && cachedPrompt.path === filePath && cachedPrompt.mtimeMs === mtimeMs) {
        return cachedPrompt.content;
      }
      const raw = readFileSync(filePath, 'utf8');
      const extracted = extractMarkdownPromptBlock(raw);
      if (extracted) {
        cachedPrompt = { path: filePath, mtimeMs, content: extracted };
        return extracted;
      }
    } catch {
      // Continue to next candidate
    }
  }

  return FALLBACK_MASTER_PROMPT;
}

export function buildFullMasterPrompt(customUserPrompt: string): string {
  const base = loadBuiltInMasterPrompt();
  const custom = customUserPrompt.trim();
  if (!custom) {
    return base;
  }
  return `${base}\n\n---\n\n# 用户自定义交易纪律（实时配置）\n\n${custom}`;
}

export function buildLiveAutopilotContext(params: {
  readonly okx: OkxLiveSnapshot;
  readonly heartbeat: HeartbeatStatus;
  readonly compaction: CompactionState;
  readonly watches: readonly WatchRule[];
  readonly nowMs?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const { okx, heartbeat, compaction, watches } = params;

  const channelSummary = okx.channels
    .map((c) => `${c.channel}:${c.state}${c.latencyMs !== null ? `(${c.latencyMs}ms)` : ''}`)
    .join(' | ');

  const nextInSec =
    heartbeat.nextTickAtMs !== null
      ? Math.max(0, Math.round((heartbeat.nextTickAtMs - nowMs) / 1000))
      : null;

  const lines: string[] = [
    '## [OKX Autopilot 实时状态卡]',
    `- 环境: ${okx.environment.toUpperCase()} | 只读WS: ${channelSummary}`,
    `- 心跳调度: ${heartbeat.paused ? '已暂停' : '运行中'} | 当前间隔 ${heartbeat.currentIntervalSec}s (允许 ${heartbeat.minIntervalSec}s~${heartbeat.maxIntervalSec}s)${nextInSec !== null ? ` | 距下次巡检 ${nextInSec}s` : ''}`,
  ];

  if (compaction.pressureRatio !== null) {
    const pct = (compaction.pressureRatio * 100).toFixed(1);
    const phaseNote =
      compaction.phase === 'delayed' && compaction.delayedUntilMs
        ? ` | 延迟压缩剩余 ${Math.max(0, Math.round((compaction.delayedUntilMs - nowMs) / 1000))}s`
        : compaction.phase !== 'normal'
          ? ` | 阶段=${compaction.phase}`
          : '';
    lines.push(
      `- 上下文水位: ${pct}% (协商阈值 ${(compaction.warnThreshold * 100).toFixed(0)}%)${phaseNote}`,
    );
  }

  if (okx.account) {
    lines.push(
      `- 账户镜像: 总权益 ${okx.account.totalEqUsdt.toFixed(2)} USDT | 可用 ${okx.account.availEqUsdt.toFixed(2)} USDT | 浮盈 ${okx.account.uplUsdt.toFixed(2)} USDT | 保证金率 ${okx.account.mgnRatioPct !== null ? `${okx.account.mgnRatioPct.toFixed(1)}%` : 'N/A'}`,
    );
  }

  if (okx.positions.length > 0) {
    const posStr = okx.positions
      .map(
        (p) =>
          `${p.instId}(${p.posSide} ${p.lever}x pos=${p.pos} upl=${p.uplUsdt.toFixed(1)} liqDist=${p.liqDistancePct !== null ? `${p.liqDistancePct.toFixed(1)}%` : '-'} tpSl=${p.tpSlStatus})`,
      )
      .join('; ');
    lines.push(`- 实时持仓 (${okx.positions.length}): ${posStr}`);
  } else {
    lines.push('- 实时持仓: 空仓 (0)');
  }

  lines.push(`- 活跃挂单: 普通委托 ${okx.openOrders.length} 笔 | 算法/TP-SL委托 ${okx.algoOrders.length} 笔`);

  const activeWatches = watches.filter((w) => w.enabled);
  if (activeWatches.length > 0) {
    lines.push(`- 当前已注册活跃事件触发 (${activeWatches.length}，避免重复创建):`);
    for (const w of activeWatches.slice(0, 15)) {
      lines.push(
        `  * ${w.id} [${w.priority}/${w.repeatMode}] ${describeConditionCompact(w)} — ${w.note}`,
      );
    }
    if (activeWatches.length > 15) {
      lines.push(`  * ... 其余 ${activeWatches.length - 15} 条可调用 autopilot_watch_list 查看`);
    }
  } else {
    lines.push('- 当前活跃事件触发: 无');
  }

  return lines.join('\n');
}

function describeConditionCompact(w: WatchRule): string {
  const c = w.condition;
  switch (c.kind) {
    case 'price_gte':
      return `${c.instId} ${c.priceField}>=${c.threshold}`;
    case 'price_lte':
      return `${c.instId} ${c.priceField}<=${c.threshold}`;
    case 'price_breakout_range':
      return `${c.instId} 突破[${c.lower},${c.upper}]`;
    case 'pct_change_window':
      return `${c.instId} ${c.windowSeconds}s波动>=${c.thresholdPct}%`;
    case 'order_status':
      return `委托(${c.ordId ?? c.algoId ?? c.instId ?? 'ANY'})->${c.targetStates.join('/')}`;
    case 'position_upl_threshold':
      return `${c.instId} ${c.metric} ${c.operator} ${c.threshold}`;
    case 'position_liq_distance':
      return `${c.instId ?? 'ALL'} 强平距<=${c.maxDistancePct}%`;
    case 'position_size_change':
      return `${c.instId} 仓位变动`;
    case 'account_mgn_ratio':
      return `保证金率<=${c.minMarginRatioPct}%`;
    case 'account_equity_drawdown':
      return `${c.windowSeconds}s权益回撤>=${c.maxDrawdownPct}%`;
    case 'scheduled_reminder':
      return `定时@${new Date(c.triggerAtMs).toISOString()}`;
  }
}

function extractMarkdownPromptBlock(markdown: string): string | null {
  const match = markdown.match(/```markdown\s*\r?\n([\s\S]*?)\r?\n```/);
  if (match && match[1]) {
    return match[1].trim();
  }
  return markdown.trim() || null;
}
