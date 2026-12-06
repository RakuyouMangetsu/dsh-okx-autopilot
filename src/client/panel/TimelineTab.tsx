import React from 'react';
import type { TimelineEntry } from '../../shared/types.js';

// ============================================================================
// Tab 3: Wakeup, Steer/Queue Dispatch, Interval & Compaction Timeline
// ============================================================================

export interface TimelineTabProps {
  readonly timeline: readonly TimelineEntry[];
}

export const TimelineTab: React.FC<TimelineTabProps> = ({ timeline }) => {
  return (
    <div className="okx-ap-card">
      <h4 className="okx-ap-section-title">
        <span>唤醒与调度事件时间线 (最近 {timeline.length} 条)</span>
      </h4>

      {timeline.length === 0 ? (
        <div className="okx-ap-muted">尚无调度事件记录。</div>
      ) : (
        <table className="okx-ap-table">
          <thead>
            <tr>
              <th style={{ width: 155 }}>时间</th>
              <th style={{ width: 130 }}>事件类型</th>
              <th style={{ width: 95 }}>投递模式</th>
              <th>摘要与详情</th>
            </tr>
          </thead>
          <tbody>
            {timeline.map((item) => {
              const modeBadge =
                item.deliveryMode === 'steer'
                  ? 'okx-ap-badge okx-ap-badge-err'
                  : item.deliveryMode === 'wakeup'
                    ? 'okx-ap-badge okx-ap-badge-ok'
                    : item.deliveryMode === 'queue'
                      ? 'okx-ap-badge okx-ap-badge-warn'
                      : 'okx-ap-badge';
              return (
                <tr key={item.id}>
                  <td className="okx-ap-muted">{new Date(item.timestampMs).toLocaleString()}</td>
                  <td>
                    <span className="okx-ap-badge">{item.kind}</span>
                  </td>
                  <td>
                    {item.deliveryMode && item.deliveryMode !== 'none' ? (
                      <span className={modeBadge}>{item.deliveryMode}</span>
                    ) : (
                      <span className="okx-ap-muted">-</span>
                    )}
                  </td>
                  <td>
                    <strong>{item.title}</strong>
                    <div className="okx-ap-muted">{item.detail}</div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
};
