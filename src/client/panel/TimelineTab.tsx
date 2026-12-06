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
        <div className="okx-ap-table-wrap">
          <table className="okx-ap-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>事件类型</th>
                <th>投递模式</th>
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
                    <td className="okx-ap-muted okx-ap-nowrap">{new Date(item.timestampMs).toLocaleString()}</td>
                    <td className="okx-ap-nowrap">
                      <span className="okx-ap-badge">{item.kind}</span>
                    </td>
                    <td className="okx-ap-nowrap">
                      {item.deliveryMode && item.deliveryMode !== 'none' ? (
                        <span className={modeBadge}>{item.deliveryMode}</span>
                      ) : (
                        <span className="okx-ap-muted">-</span>
                      )}
                    </td>
                    <td className="okx-ap-break">
                      <strong>{item.title}</strong>
                      <div className="okx-ap-muted okx-ap-break">{item.detail}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
