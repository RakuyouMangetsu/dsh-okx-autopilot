import React from 'react';
import type { OkxLiveSnapshot } from '../../shared/types.js';

// ============================================================================
// Tab 1: Read-Only Live Portfolio, Positions (with TP/SL badges), & Orders
// Pure observation — manual close/cancel actions belong in OKX Web/App.
// ============================================================================

export interface LivePortfolioTabProps {
  readonly okx: OkxLiveSnapshot;
}

export const LivePortfolioTab: React.FC<LivePortfolioTabProps> = ({ okx }) => {
  const acc = okx.account;
  const tickers = Object.values(okx.tickers);

  return (
    <>
      {!okx.credentialsConfigured && (
        <div className="okx-ap-card" style={{ borderColor: 'var(--dsw-alias-state-warn-primary, #d29922)' }}>
          <strong>尚未加载独立只读 OKX 令牌文件</strong>
          <p className="okx-ap-muted" style={{ margin: '6px 0 0' }}>
            请前往「配置与提示词」标签页查看独立令牌文件路径（可一键生成空白模板），手动编辑填入 OKX 只读 API 凭证后点击「重新加载令牌文件」即可开启实时监听（插件永不发起任何写请求）。
          </p>
        </div>
      )}

      {/* Account Metric Cards */}
      <div className="okx-ap-grid">
        <div className="okx-ap-card">
          <div className="okx-ap-card-label">账户总权益 (USDT)</div>
          <div className="okx-ap-card-val">{acc ? acc.totalEqUsdt.toFixed(2) : '--'}</div>
        </div>
        <div className="okx-ap-card">
          <div className="okx-ap-card-label">可用保证金 (USDT)</div>
          <div className="okx-ap-card-val">{acc ? acc.availEqUsdt.toFixed(2) : '--'}</div>
        </div>
        <div className="okx-ap-card">
          <div className="okx-ap-card-label">未实现盈亏 (USDT)</div>
          <div
            className="okx-ap-card-val"
            style={{
              color: acc
                ? acc.uplUsdt >= 0
                  ? 'var(--dsw-alias-state-success-primary, #3fb950)'
                  : 'var(--dsw-alias-state-error-primary, #f85149)'
                : undefined,
            }}
          >
            {acc ? `${acc.uplUsdt >= 0 ? '+' : ''}${acc.uplUsdt.toFixed(2)}` : '--'}
          </div>
        </div>
        <div className="okx-ap-card">
          <div className="okx-ap-card-label">维持保证金率</div>
          <div className="okx-ap-card-val">
            {acc && acc.mgnRatioPct !== null ? `${acc.mgnRatioPct.toFixed(1)}%` : '--'}
          </div>
        </div>
      </div>

      {/* Live Tickers Strip */}
      {tickers.length > 0 && (
        <div className="okx-ap-card">
          <h4 className="okx-ap-section-title">实时行情快照 (Public WS)</h4>
          <div className="okx-ap-status-strip">
            {tickers.map((t) => (
              <span key={t.instId} className="okx-ap-badge">
                <strong>{t.instId}</strong>
                <span>{t.last}</span>
                {t.chg24hPct !== null && (
                  <span className={t.chg24hPct >= 0 ? 'okx-ap-badge-ok' : 'okx-ap-badge-err'}>
                    {t.chg24hPct >= 0 ? '+' : ''}
                    {t.chg24hPct.toFixed(2)}%
                  </span>
                )}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Positions Table with TP/SL Protection Coverage */}
      <div className="okx-ap-card">
        <h4 className="okx-ap-section-title">
          <span>当前持仓 ({okx.positions.length})</span>
          <span className="okx-ap-muted">
            只读镜像 · 手工平仓/应急干预请前往 OKX Web/App
          </span>
        </h4>
        {okx.positions.length === 0 ? (
          <div className="okx-ap-muted">当前无持仓。</div>
        ) : (
          <div className="okx-ap-table-wrap">
            <table className="okx-ap-table">
            <thead>
              <tr>
                <th>标的</th>
                <th>方向 / 杠杆</th>
                <th>持仓量</th>
                <th>开仓均价</th>
                <th>标记价</th>
                <th>强平价 (距离)</th>
                <th>未实现盈亏</th>
                <th>离线止损保护</th>
              </tr>
            </thead>
            <tbody>
              {okx.positions.map((p) => {
                const liqWarn = p.liqDistancePct !== null && p.liqDistancePct < 8;
                const tpSlBadgeClass =
                  p.tpSlStatus === 'protected'
                    ? 'okx-ap-badge okx-ap-badge-ok'
                    : p.tpSlStatus === 'partial'
                      ? 'okx-ap-badge okx-ap-badge-warn'
                      : 'okx-ap-badge okx-ap-badge-err';
                const tpSlLabel =
                  p.tpSlStatus === 'protected'
                    ? `已保护 (SL:${p.stopLossTriggerPx ?? 'Trailing'})`
                    : p.tpSlStatus === 'partial'
                      ? `部分保护 (SL:${p.stopLossTriggerPx ?? '-'})`
                      : '裸仓无止损';

                return (
                  <tr key={p.posId}>
                    <td>
                      <strong>{p.instId}</strong>
                      <div className="okx-ap-muted">{p.mgnMode}</div>
                    </td>
                    <td>
                      {p.posSide} · {p.lever}x
                    </td>
                    <td>
                      {p.pos}
                      {p.notionalUsd > 0 && (
                        <div className="okx-ap-muted">${p.notionalUsd.toFixed(0)}</div>
                      )}
                    </td>
                    <td>{p.avgPx}</td>
                    <td>{p.markPx}</td>
                    <td className={liqWarn ? 'okx-ap-badge-err' : undefined}>
                      {p.liqPx ?? '--'}
                      {p.liqDistancePct !== null && ` (${p.liqDistancePct.toFixed(1)}%)`}
                    </td>
                    <td className={p.uplUsdt >= 0 ? 'okx-ap-badge-ok' : 'okx-ap-badge-err'}>
                      {p.uplUsdt >= 0 ? '+' : ''}
                      {p.uplUsdt.toFixed(2)} ({p.uplRatioPct.toFixed(2)}%)
                    </td>
                    <td>
                      <span className={tpSlBadgeClass}>{tpSlLabel}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        )}
      </div>

      {/* Open Limit Orders */}
      <div className="okx-ap-card">
        <h4 className="okx-ap-section-title">活跃普通挂单 ({okx.openOrders.length})</h4>
        {okx.openOrders.length === 0 ? (
          <div className="okx-ap-muted">当前无未成交普通挂单。</div>
        ) : (
          <div className="okx-ap-table-wrap">
            <table className="okx-ap-table">
            <thead>
              <tr>
                <th>标的</th>
                <th>类型 / 方向</th>
                <th>委托价</th>
                <th>已成 / 总量</th>
                <th>只减仓</th>
                <th>附带TP/SL</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {okx.openOrders.map((o) => (
                <tr key={o.ordId}>
                  <td>
                    <strong>{o.instId}</strong>
                    <div className="okx-ap-muted">{o.ordId}</div>
                  </td>
                  <td>
                    {o.ordType} · {o.side} ({o.posSide})
                  </td>
                  <td>{o.px ?? 'market'}</td>
                  <td>
                    {o.accFillSz} / {o.sz}
                  </td>
                  <td>{o.reduceOnly ? '是' : '否'}</td>
                  <td>{o.attachAlgoOrdsCount > 0 ? `${o.attachAlgoOrdsCount} 组` : '-'}</td>
                  <td>{o.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </div>

      {/* Algo / TP-SL / OCO / Trigger Orders */}
      <div className="okx-ap-card">
        <h4 className="okx-ap-section-title">活跃算法 / 止盈止损 / 条件单 ({okx.algoOrders.length})</h4>
        {okx.algoOrders.length === 0 ? (
          <div className="okx-ap-muted">当前无活跃条件/止盈止损算法单。</div>
        ) : (
          <div className="okx-ap-table-wrap">
            <table className="okx-ap-table">
            <thead>
              <tr>
                <th>标的</th>
                <th>算法类型</th>
                <th>方向</th>
                <th>数量 / 比例</th>
                <th>止盈触发价</th>
                <th>止损触发价</th>
                <th>计划/回调</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {okx.algoOrders.map((a) => (
                <tr key={a.algoId}>
                  <td>
                    <strong>{a.instId}</strong>
                    <div className="okx-ap-muted">{a.algoId}</div>
                  </td>
                  <td>{a.ordType}</td>
                  <td>
                    {a.side} ({a.posSide})
                  </td>
                  <td>{a.closeFraction === '1' ? '全仓 100%' : (a.sz ?? '-')}</td>
                  <td>{a.tpTriggerPx ?? '-'}</td>
                  <td>{a.slTriggerPx ?? '-'}</td>
                  <td>
                    {a.triggerPx !== null
                      ? `trigger=${a.triggerPx}`
                      : a.callbackRatio !== null
                        ? `cb=${(a.callbackRatio * 100).toFixed(2)}%`
                        : '-'}
                  </td>
                  <td>{a.state}</td>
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
