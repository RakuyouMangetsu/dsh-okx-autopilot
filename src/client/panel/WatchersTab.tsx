import React, { useState } from 'react';
import type { CreateWatchRequest } from '../../shared/protocol.js';
import type { WatchCategory, WatchPriority, WatchRepeatMode, WatchRule } from '../../shared/types.js';
import { autopilotApi } from '../api.js';

// ============================================================================
// Tab 2: Real-Time Condition Watchers & Alert Manager
// ============================================================================

export interface WatchersTabProps {
  readonly watches: readonly WatchRule[];
  readonly onRefresh: () => Promise<void>;
}

export const WatchersTab: React.FC<WatchersTabProps> = ({ watches, onRefresh }) => {
  const [filterCat, setFilterCat] = useState<'all' | WatchCategory>('all');
  const [kind, setKind] = useState<
    'price_gte' | 'price_lte' | 'pct_change_window' | 'order_status' | 'position_liq_distance' | 'account_mgn_ratio' | 'scheduled_reminder'
  >('price_gte');
  const [instId, setInstId] = useState('BTC-USDT-SWAP');
  const [threshold, setThreshold] = useState('100000');
  const [windowSec, setWindowSec] = useState('300');
  const [ordId, setOrdId] = useState('');
  const [delayMinutes, setDelayMinutes] = useState('30');
  const [priority, setPriority] = useState<WatchPriority>('urgent');
  const [repeatMode, setRepeatMode] = useState<WatchRepeatMode>('once');
  const [cooldownSec, setCooldownSec] = useState('300');
  const [note, setNote] = useState('');
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const visible = filterCat === 'all' ? watches : watches.filter((w) => w.category === filterCat);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrMsg(null);
    if (!note.trim()) {
      setErrMsg('请填写提醒备注（供主 Agent 被唤醒时参考的处置预案）。');
      return;
    }

    let req: CreateWatchRequest;
    const numVal = Number(threshold);
    try {
      if (kind === 'price_gte' || kind === 'price_lte') {
        req = {
          category: 'price',
          condition: { kind, instId: instId.trim(), priceField: 'last', threshold: numVal },
          priority,
          repeatMode,
          cooldownSeconds: repeatMode === 'cooldown' ? Number(cooldownSec) : undefined,
          note: note.trim(),
        };
      } else if (kind === 'pct_change_window') {
        req = {
          category: 'price',
          condition: {
            kind: 'pct_change_window',
            instId: instId.trim(),
            windowSeconds: Number(windowSec),
            thresholdPct: numVal,
            direction: 'both',
          },
          priority,
          repeatMode,
          cooldownSeconds: repeatMode === 'cooldown' ? Number(cooldownSec) : undefined,
          note: note.trim(),
        };
      } else if (kind === 'order_status') {
        req = {
          category: 'order',
          condition: {
            kind: 'order_status',
            instId: instId.trim() || undefined,
            ordId: ordId.trim() || undefined,
            targetStates: ['filled', 'partially_filled', 'triggered', 'effective'],
          },
          priority,
          repeatMode,
          cooldownSeconds: repeatMode === 'cooldown' ? Number(cooldownSec) : undefined,
          note: note.trim(),
        };
      } else if (kind === 'position_liq_distance') {
        req = {
          category: 'position',
          condition: {
            kind: 'position_liq_distance',
            instId: instId.trim() || undefined,
            maxDistancePct: numVal,
          },
          priority,
          repeatMode,
          cooldownSeconds: repeatMode === 'cooldown' ? Number(cooldownSec) : undefined,
          note: note.trim(),
        };
      } else if (kind === 'account_mgn_ratio') {
        req = {
          category: 'account',
          condition: {
            kind: 'account_mgn_ratio',
            minMarginRatioPct: numVal,
          },
          priority,
          repeatMode,
          cooldownSeconds: repeatMode === 'cooldown' ? Number(cooldownSec) : undefined,
          note: note.trim(),
        };
      } else {
        const triggerAtMs = Date.now() + Math.max(1, Number(delayMinutes)) * 60 * 1000;
        req = {
          category: 'schedule',
          condition: { kind: 'scheduled_reminder', triggerAtMs },
          priority,
          repeatMode: 'once',
          note: note.trim(),
        };
      }

      setSaving(true);
      await autopilotApi.createWatch(req);
      setNote('');
      await onRefresh();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (w: WatchRule) => {
    await autopilotApi.updateWatch(w.id, { enabled: !w.enabled });
    await onRefresh();
  };

  const handleDelete = async (id: string) => {
    await autopilotApi.deleteWatch(id);
    await onRefresh();
  };

  return (
    <>
      {/* Human Quick-Add Watch Form */}
      <form className="okx-ap-card" onSubmit={handleCreate}>
        <h4 className="okx-ap-section-title">新增事件触发条件（人工创建）</h4>
        <div className="okx-ap-form-row">
          <div className="okx-ap-field">
            <label>条件类型</label>
            <select className="okx-ap-select" value={kind} onChange={(e) => setKind(e.target.value as any)}>
              <option value="price_gte">价格突破 (&gt;=)</option>
              <option value="price_lte">价格跌破 (&lt;=)</option>
              <option value="pct_change_window">窗口涨跌幅异动 (%)</option>
              <option value="order_status">挂单/算法单成交触发</option>
              <option value="position_liq_distance">持仓强平距离预警 (%)</option>
              <option value="account_mgn_ratio">保证金率预警 (%)</option>
              <option value="scheduled_reminder">定时事务提醒 (N分钟后)</option>
            </select>
          </div>

          {kind !== 'account_mgn_ratio' && kind !== 'scheduled_reminder' && (
            <div className="okx-ap-field">
              <label>标的 instId</label>
              <input className="okx-ap-input" value={instId} onChange={(e) => setInstId(e.target.value)} placeholder="BTC-USDT-SWAP" />
            </div>
          )}

          {kind === 'order_status' && (
            <div className="okx-ap-field">
              <label>指定 ordId (留空监听全部)</label>
              <input className="okx-ap-input" value={ordId} onChange={(e) => setOrdId(e.target.value)} placeholder="可选" />
            </div>
          )}

          {kind !== 'order_status' && kind !== 'scheduled_reminder' && (
            <div className="okx-ap-field">
              <label>
                {kind === 'pct_change_window'
                  ? '波动阈值 (%)'
                  : kind === 'position_liq_distance'
                    ? '最大强平距离 (%)'
                    : kind === 'account_mgn_ratio'
                      ? '最低保证金率 (%)'
                      : '目标价格'}
              </label>
              <input className="okx-ap-input" type="number" step="any" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
            </div>
          )}

          {kind === 'pct_change_window' && (
            <div className="okx-ap-field">
              <label>时间窗口 (秒)</label>
              <input className="okx-ap-input" type="number" value={windowSec} onChange={(e) => setWindowSec(e.target.value)} />
            </div>
          )}

          {kind === 'scheduled_reminder' && (
            <div className="okx-ap-field">
              <label>多少分钟后触发</label>
              <input className="okx-ap-input" type="number" min={1} value={delayMinutes} onChange={(e) => setDelayMinutes(e.target.value)} />
            </div>
          )}

          <div className="okx-ap-field">
            <label>忙碌投递优先级</label>
            <select className="okx-ap-select" value={priority} onChange={(e) => setPriority(e.target.value as WatchPriority)}>
              <option value="urgent">紧急 (Steer 实时插队)</option>
              <option value="normal">常规 (Queue 排队)</option>
            </select>
          </div>

          {kind !== 'scheduled_reminder' && (
            <div className="okx-ap-field">
              <label>重复模式</label>
              <select className="okx-ap-select" value={repeatMode} onChange={(e) => setRepeatMode(e.target.value as WatchRepeatMode)}>
                <option value="once">单次触发</option>
                <option value="cooldown">冷却后可重复</option>
              </select>
            </div>
          )}

          {repeatMode === 'cooldown' && kind !== 'scheduled_reminder' && (
            <div className="okx-ap-field">
              <label>冷却时间 (秒)</label>
              <input className="okx-ap-input" type="number" min={1} value={cooldownSec} onChange={(e) => setCooldownSec(e.target.value)} />
            </div>
          )}
        </div>

        <div className="okx-ap-form-row" style={{ marginTop: 10 }}>
          <div className="okx-ap-field" style={{ flex: 1, minWidth: 260 }}>
            <label>触发处置备忘 (写给主 Agent 的提醒上下文)</label>
            <input
              className="okx-ap-input"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：突破关键阻力位，检查是否取消空单挂单并评估回踩接多"
            />
          </div>
          <button type="submit" className="okx-ap-btn okx-ap-btn-primary" disabled={saving}>
            {saving ? '创建中...' : '+ 添加事件触发'}
          </button>
        </div>

        {errMsg && (
          <div className="okx-ap-badge-err okx-ap-feedback">
            {errMsg}
          </div>
        )}
      </form>

      {/* Active & Historical Watch Table */}
      <div className="okx-ap-card">
        <div className="okx-ap-section-title">
          <span>事件触发规则列表 ({visible.length})</span>
          <div className="okx-ap-controls">
            {(['all', 'price', 'order', 'position', 'account', 'schedule'] as const).map((cat) => (
              <button
                key={cat}
                type="button"
                className={`okx-ap-btn ${filterCat === cat ? 'okx-ap-btn-primary' : ''}`}
                onClick={() => setFilterCat(cat)}
              >
                {cat === 'all' ? '全部' : cat}
              </button>
            ))}
          </div>
        </div>

        {visible.length === 0 ? (
          <div className="okx-ap-muted">暂无事件触发规则。主 Agent 可通过 autopilot_watch_add 自动创建，或由你在上方添加。</div>
        ) : (
          <div className="okx-ap-table-wrap">
            <table className="okx-ap-table">
              <thead>
                <tr>
                  <th>状态 / 来源</th>
                  <th>类别 / 条件</th>
                  <th>优先级</th>
                  <th>模式 / 触发次数</th>
                  <th>处置备忘</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((w) => (
                  <tr key={w.id} style={{ opacity: w.enabled ? 1 : 0.55 }}>
                    <td className="okx-ap-nowrap">
                      <div>
                        <span className={`okx-ap-badge ${w.enabled ? 'okx-ap-badge-ok' : ''}`}>
                          {w.enabled ? '监听中' : '已停用'}
                        </span>
                      </div>
                      <div className="okx-ap-muted" style={{ marginTop: 4 }}>
                        {w.source === 'agent' ? 'Agent' : '人工'}
                      </div>
                    </td>
                    <td className="okx-ap-break" style={{ minWidth: 200 }}>
                      <strong>{w.category}</strong>
                      <div className="okx-ap-muted okx-ap-mono okx-ap-break">{JSON.stringify(w.condition)}</div>
                    </td>
                    <td className="okx-ap-nowrap">
                      <span className={`okx-ap-badge ${w.priority === 'urgent' ? 'okx-ap-badge-err' : ''}`}>
                        {w.priority === 'urgent' ? 'Steer' : 'Queue'}
                      </span>
                    </td>
                    <td className="okx-ap-nowrap">
                      <div>{w.repeatMode === 'once' ? '单次' : `冷却 ${w.cooldownSeconds ?? 0}s`}</div>
                      <div className="okx-ap-muted">已触发 {w.triggerCount} 次</div>
                    </td>
                    <td className="okx-ap-break" style={{ minWidth: 180 }}>
                      {w.note}
                    </td>
                    <td className="okx-ap-nowrap">
                      <div className="okx-ap-controls" style={{ flexWrap: 'nowrap' }}>
                        <button type="button" className="okx-ap-btn" onClick={() => void handleToggle(w)}>
                          {w.enabled ? '停用' : '启用'}
                        </button>
                        <button type="button" className="okx-ap-btn okx-ap-btn-danger" onClick={() => void handleDelete(w.id)}>
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
};
