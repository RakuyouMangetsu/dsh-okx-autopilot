import React, { useEffect, useState } from 'react';
import { autopilotApi } from '../api.js';
import { formatCountdown, useAutopilotState, useNowMs } from '../store.js';

// ============================================================================
// Master Trading Session Companion Status Dock (`conversation.input.dock`)
// Renders ONLY on the bound global master trading session.
// Width matches the composer card (`--dsh-composer-card-max-width`) and uses
// compact footer-scale typography matching DSH composer stats.
// ============================================================================

export interface TradingDockBarProps {
  readonly sessionId?: string;
  readonly onOpenDashboard?: () => void;
}

export const TradingDockBar: React.FC<TradingDockBarProps> = ({
  sessionId,
  onOpenDashboard,
}) => {
  const { state, refresh } = useAutopilotState();
  const nowMs = useNowMs(1000);
  const [busy, setBusy] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);

  useEffect(() => {
    if (!confirmStop) return;
    const t = setTimeout(() => setConfirmStop(false), 3500);
    return () => clearTimeout(t);
  }, [confirmStop]);

  if (!state || !sessionId || state.config.masterSessionId !== sessionId) {
    return null;
  }

  const allConnected = state.okx.channels.every((c) => c.state === 'connected');
  const anyError = state.okx.channels.some((c) => c.state === 'error');
  const wsDotClass = allConnected
    ? 'okx-ap-dot okx-ap-dot-ok'
    : anyError
      ? 'okx-ap-dot okx-ap-dot-err'
      : 'okx-ap-dot okx-ap-dot-warn';

  const activeWatches = state.watches.filter((w) => w.enabled).length;
  const posCount = state.okx.positions.length;
  const protectedCount = posCount - state.okx.unprotectedPositionsCount;
  const ctxPct =
    state.compaction.pressureRatio !== null
      ? `${(state.compaction.pressureRatio * 100).toFixed(0)}%`
      : '--';

  const handleTogglePause = async () => {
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

  return (
    <div className="okx-ap-dock-wrap">
      <div className="okx-ap-dock" data-testid="okx-autopilot-dock">
        <div className="okx-ap-dock-left">
          <span
            className={`okx-ap-dock-pill ${state.okx.environment === 'live' ? 'okx-ap-badge-live' : 'okx-ap-badge-demo'}`}
          >
            <span className={wsDotClass} style={{ width: 6, height: 6 }} />
            OKX {state.okx.environment.toUpperCase()}
          </span>
          <span>
            巡检 <strong>{state.config.paused ? '暂停' : formatCountdown(state.heartbeat.nextTickAtMs, nowMs)}</strong>{' '}
            ({state.heartbeat.currentIntervalSec}s)
          </span>
          <span>
            持仓 <strong>{posCount}</strong>
            {posCount > 0 && (
              <span className={state.okx.unprotectedPositionsCount > 0 ? 'okx-ap-badge-err' : 'okx-ap-badge-ok'}>
                {' '}({protectedCount}/{posCount} 止损)
              </span>
            )}
          </span>
          <span>
            事件触发 <strong>{activeWatches}</strong>
          </span>
          <span>
            上下文 <strong>{ctxPct}</strong>
            {state.compaction.phase !== 'normal' && (
              <span className="okx-ap-badge-warn"> [{state.compaction.phase}]</span>
            )}
          </span>
        </div>

        <div className="okx-ap-dock-right">
          {onOpenDashboard && (
            <button type="button" className="okx-ap-dock-btn" onClick={onOpenDashboard}>
              控制面板
            </button>
          )}
          <button type="button" className="okx-ap-dock-btn" disabled={busy} onClick={handleTriggerNow}>
            立即巡检
          </button>
          <button
            type="button"
            className={`okx-ap-dock-btn ${state.config.paused ? 'okx-ap-dock-btn-primary' : 'okx-ap-dock-btn-warn'}`}
            disabled={busy}
            onClick={handleTogglePause}
          >
            {state.config.paused ? '恢复' : '暂停'}
          </button>
          <button
            type="button"
            className={`okx-ap-dock-btn ${confirmStop ? 'okx-ap-dock-btn-danger-armed' : 'okx-ap-dock-btn-danger'}`}
            disabled={busy}
            title="通知 Agent 撤销所有建仓委托（保留止盈止损且不平仓），清空全部事件触发并暂停唤醒"
            onClick={handleSafeStop}
          >
            {confirmStop ? '确认停止?' : '停止'}
          </button>
        </div>
      </div>
    </div>
  );
};
