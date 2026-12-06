import React, { useEffect, useState } from 'react';
import { autopilotApi } from '../api.js';
import { formatCountdown, useAutopilotState, useNowMs } from '../store.js';
import { LivePortfolioTab } from './LivePortfolioTab.js';
import { SettingsPromptTab } from './SettingsPromptTab.js';
import { TimelineTab } from './TimelineTab.js';
import { WatchersTab } from './WatchersTab.js';

// ============================================================================
// Full-Screen Trading Control Panel (`main` slot, key='okx-autopilot')
// ============================================================================

export interface AutopilotDashboardProps {
  readonly onOpenMasterSession?: (sessionId: string) => void;
}

type DashboardTab = 'portfolio' | 'watchers' | 'timeline' | 'settings';

export const AutopilotDashboard: React.FC<AutopilotDashboardProps> = ({ onOpenMasterSession }) => {
  const { state, loading, error, refresh } = useAutopilotState();
  const nowMs = useNowMs(1000);
  const [activeTab, setActiveTab] = useState<DashboardTab>('portfolio');
  const [busy, setBusy] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);

  useEffect(() => {
    if (!confirmStop) return;
    const t = setTimeout(() => setConfirmStop(false), 3500);
    return () => clearTimeout(t);
  }, [confirmStop]);

  if (loading && !state) {
    return (
      <div className="okx-ap-root" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="okx-ap-muted">正在连接 OKX Autopilot 后台服务...</div>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="okx-ap-root" style={{ alignItems: 'center', justifyContent: 'center', gap: 10 }}>
        <div className="okx-ap-badge-err">无法读取 OKX Autopilot 状态: {error ?? '未知错误'}</div>
        <button type="button" className="okx-ap-btn" onClick={() => void refresh()}>
          重试
        </button>
      </div>
    );
  }

  const handlePauseToggle = async () => {
    setBusy(true);
    try {
      if (state.config.paused) {
        await autopilotApi.resume();
      } else {
        await autopilotApi.pause();
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleTriggerNow = async () => {
    setBusy(true);
    try {
      await autopilotApi.triggerNow();
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const handleSafeStop = async () => {
    if (!confirmStop) {
      setConfirmStop(true);
      return;
    }
    setConfirmStop(false);
    setBusy(true);
    try {
      await autopilotApi.safeStop();
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const pressureRatio = state.compaction.pressureRatio ?? 0;
  const pressurePct = state.compaction.pressureRatio !== null ? `${(pressureRatio * 100).toFixed(1)}%` : '--';
  const pressureColor =
    pressureRatio >= state.compaction.criticalThreshold
      ? 'var(--dsw-alias-state-error-primary, #f85149)'
      : pressureRatio >= state.compaction.warnThreshold
        ? 'var(--dsw-alias-state-warn-primary, #f59e0b)'
        : 'var(--dsw-alias-button-info-fill, #4176e6)';

  const activeWatchCount = state.watches.filter((w) => w.enabled).length;

  return (
    <div className="okx-ap-root">
      {/* Top Global Status & Controls Bar */}
      <div className="okx-ap-topbar">
        <div className="okx-ap-title-group">
          <span className="okx-ap-title">OKX Autopilot 控制面板</span>
          <span className="okx-ap-muted">by RakuyouMangetsu &amp; 氖基米[Gemini-4-Neon]</span>
          <span className={`okx-ap-badge ${state.okx.environment === 'live' ? 'okx-ap-badge-live' : 'okx-ap-badge-demo'}`}>
            {state.okx.environment === 'live' ? 'LIVE 实盘只读监控' : 'DEMO 模拟盘监控'}
          </span>
          {state.okx.channels.map((ch) => {
            const dotClass =
              ch.state === 'connected'
                ? 'okx-ap-dot okx-ap-dot-ok'
                : ch.state === 'error'
                  ? 'okx-ap-dot okx-ap-dot-err'
                  : 'okx-ap-dot okx-ap-dot-warn';
            return (
              <span key={ch.channel} className="okx-ap-badge" title={ch.lastError ?? ch.state}>
                <span className={dotClass} />
                {ch.channel}
                {ch.latencyMs !== null ? ` ${ch.latencyMs}ms` : ''}
              </span>
            );
          })}
        </div>

        <div className="okx-ap-status-strip">
          {/* Master Session Pill */}
          <span className="okx-ap-badge">
            主会话: <strong>{state.masterAgent.state}</strong>
            {state.masterAgent.activeSubagentCount > 0 && (
              <span> · 子Agent {state.masterAgent.activeSubagentCount}</span>
            )}
          </span>
          {state.masterAgent.sessionId && onOpenMasterSession && (
            <button
              type="button"
              className="okx-ap-btn"
              onClick={() => onOpenMasterSession(state.masterAgent.sessionId!)}
            >
              进入主对话
            </button>
          )}

          {/* Heartbeat Countdown */}
          <span className="okx-ap-badge" title={state.heartbeat.lastIntervalReason}>
            下次巡检:{' '}
            <strong>
              {state.config.paused ? '已暂停' : formatCountdown(state.heartbeat.nextTickAtMs, nowMs)}
            </strong>{' '}
            ({state.heartbeat.currentIntervalSec}s)
          </span>

          {/* Context Pressure Gauge */}
          <span className="okx-ap-badge" title={`压缩协商阶段: ${state.compaction.phase}`}>
            <span>上下文 {pressurePct}</span>
            <span className="okx-ap-bar">
              <span
                className="okx-ap-bar-fill"
                style={{ width: `${Math.min(100, Math.round(pressureRatio * 100))}%`, background: pressureColor }}
              />
            </span>
            {state.compaction.phase === 'delayed' && state.compaction.delayedUntilMs && (
              <span className="okx-ap-badge-warn">
                延压 {formatCountdown(state.compaction.delayedUntilMs, nowMs)}
              </span>
            )}
          </span>

          {/* Controls (Scheduler only, no direct trade API calls) */}
          <div className="okx-ap-controls">
            <button type="button" className="okx-ap-btn" disabled={busy} onClick={handleTriggerNow}>
              立即巡检
            </button>
            <button
              type="button"
              className={`okx-ap-btn ${state.config.paused ? 'okx-ap-btn-primary' : 'okx-ap-btn-warn'}`}
              disabled={busy}
              onClick={handlePauseToggle}
            >
              {state.config.paused ? '恢复自动唤醒' : '暂停自动唤醒'}
            </button>
            <button
              type="button"
              className={`okx-ap-btn ${confirmStop ? 'okx-ap-dock-btn-danger-armed' : 'okx-ap-btn-danger'}`}
              disabled={busy}
              title="通知 Agent 撤销所有建仓委托（保留止盈止损且不平仓），清空全部事件触发并暂停唤醒"
              onClick={handleSafeStop}
            >
              {confirmStop ? '确认停止?' : '停止'}
            </button>
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="okx-ap-tabs">
        <button
          type="button"
          className={`okx-ap-tab ${activeTab === 'portfolio' ? 'okx-ap-tab-active' : ''}`}
          onClick={() => setActiveTab('portfolio')}
        >
          实盘监控 ({state.okx.positions.length} 仓 / {state.okx.openOrders.length + state.okx.algoOrders.length} 挂单)
        </button>
        <button
          type="button"
          className={`okx-ap-tab ${activeTab === 'watchers' ? 'okx-ap-tab-active' : ''}`}
          onClick={() => setActiveTab('watchers')}
        >
          事件触发 ({activeWatchCount})
        </button>
        <button
          type="button"
          className={`okx-ap-tab ${activeTab === 'timeline' ? 'okx-ap-tab-active' : ''}`}
          onClick={() => setActiveTab('timeline')}
        >
          调度时间线 ({state.timeline.length})
        </button>
        <button
          type="button"
          className={`okx-ap-tab ${activeTab === 'settings' ? 'okx-ap-tab-active' : ''}`}
          onClick={() => setActiveTab('settings')}
        >
          配置与提示词
        </button>
      </div>

      {/* Active Tab Content */}
      <div className="okx-ap-body">
        {activeTab === 'portfolio' && <LivePortfolioTab okx={state.okx} />}
        {activeTab === 'watchers' && <WatchersTab watches={state.watches} onRefresh={refresh} />}
        {activeTab === 'timeline' && <TimelineTab timeline={state.timeline} />}
        {activeTab === 'settings' && <SettingsPromptTab state={state} onRefresh={refresh} />}
      </div>
    </div>
  );
};
