import React, { useEffect, useState } from 'react';
import type { CredentialsTestResponse, SessionListItem } from '../../shared/protocol.js';
import type { AutopilotDashboardState, OkxEnvironment } from '../../shared/types.js';
import { autopilotApi } from '../api.js';

// ============================================================================
// Tab 4: Independent Read-Only Key, Master Session, Scheduler & Prompt Studio
// ============================================================================

export interface SettingsPromptTabProps {
  readonly state: AutopilotDashboardState;
  readonly onRefresh: () => Promise<void>;
}

export const SettingsPromptTab: React.FC<SettingsPromptTabProps> = ({ state, onRefresh }) => {
  const cfg = state.config;

  // Standalone token file path & status
  const [credentialsFilePath, setCredentialsFilePath] = useState(cfg.credentialsFilePath);
  const [credMessage, setCredMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<CredentialsTestResponse | null>(null);

  // Sessions
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [sessionQuery, setSessionQuery] = useState('');
  const [loadingSessions, setLoadingSessions] = useState(false);

  // Config form
  const [environment, setEnvironment] = useState<OkxEnvironment>(cfg.environment);
  const [defaultIntervalSec, setDefaultIntervalSec] = useState(String(cfg.defaultIntervalSec));
  const [minIntervalSec, setMinIntervalSec] = useState(String(cfg.minIntervalSec));
  const [maxIntervalSec, setMaxIntervalSec] = useState(String(cfg.maxIntervalSec));
  const [coalesceWindowMs, setCoalesceWindowMs] = useState(String(cfg.coalesceWindowMs));
  const [warnRatioPct, setWarnRatioPct] = useState(String(Math.round(cfg.compactionWarnRatio * 100)));
  const [critRatioPct, setCritRatioPct] = useState(String(Math.round(cfg.compactionCriticalRatio * 100)));
  const [resetOnTurn, setResetOnTurn] = useState(cfg.resetTimerOnActiveTurn);
  const [watchedText, setWatchedText] = useState(cfg.watchedInstruments.join(', '));
  const [customPrompt, setCustomPrompt] = useState(cfg.customUserPrompt);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const loadSessions = async () => {
    setLoadingSessions(true);
    try {
      const list = await autopilotApi.listSessions();
      setSessions(list);
    } catch {
      // Keep previous list on transient error
    } finally {
      setLoadingSessions(false);
    }
  };

  useEffect(() => {
    void loadSessions();
  }, [cfg.masterSessionId]);

  useEffect(() => {
    setCredentialsFilePath(cfg.credentialsFilePath);
    setEnvironment(cfg.environment);
    setDefaultIntervalSec(String(cfg.defaultIntervalSec));
    setMinIntervalSec(String(cfg.minIntervalSec));
    setMaxIntervalSec(String(cfg.maxIntervalSec));
    setCoalesceWindowMs(String(cfg.coalesceWindowMs));
    setWarnRatioPct(String(Math.round(cfg.compactionWarnRatio * 100)));
    setCritRatioPct(String(Math.round(cfg.compactionCriticalRatio * 100)));
    setResetOnTurn(cfg.resetTimerOnActiveTurn);
    setWatchedText(cfg.watchedInstruments.join(', '));
    setCustomPrompt(cfg.customUserPrompt);
  }, [
    cfg.credentialsFilePath,
    cfg.environment,
    cfg.defaultIntervalSec,
    cfg.minIntervalSec,
    cfg.maxIntervalSec,
    cfg.coalesceWindowMs,
    cfg.compactionWarnRatio,
    cfg.compactionCriticalRatio,
    cfg.resetTimerOnActiveTurn,
    cfg.watchedInstruments.join(','),
    cfg.customUserPrompt,
  ]);

  const handleSaveTokenFilePath = async (e: React.FormEvent) => {
    e.preventDefault();
    setCredMessage(null);
    try {
      await autopilotApi.updateConfig({ credentialsFilePath: credentialsFilePath.trim() });
      const desc = await autopilotApi.reloadCredentials();
      setCredMessage(
        desc.configured
          ? `已切换并加载只读令牌文件 (${desc.maskedApiKey ?? '****'})。`
          : `路径已保存，当前状态：${desc.error ?? desc.status}`,
      );
      await onRefresh();
    } catch (err) {
      setCredMessage(`保存路径失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleReloadTokenFile = async () => {
    setCredMessage(null);
    try {
      const desc = await autopilotApi.reloadCredentials();
      setCredMessage(
        desc.configured
          ? `令牌文件热重载成功 (${desc.maskedApiKey ?? '****'})，已重连监听通道。`
          : `令牌文件尚未就绪：${desc.error ?? desc.status}`,
      );
      await onRefresh();
    } catch (err) {
      setCredMessage(`重载失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleInitTemplate = async () => {
    setCredMessage(null);
    try {
      const res = await autopilotApi.initCredentialsTemplate();
      setCredMessage(res.message);
      await onRefresh();
    } catch (err) {
      setCredMessage(`生成模板失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleTestCreds = async () => {
    setTestResult(null);
    const res = await autopilotApi.testCredentials();
    setTestResult(res);
  };

  const handleBindSession = async (sessionId: string | null) => {
    await autopilotApi.bindSession(sessionId);
    await onRefresh();
    await loadSessions();
  };

  const handleCreateSession = async () => {
    await autopilotApi.createMasterSession();
    await onRefresh();
    await loadSessions();
  };

  const normalizedQuery = sessionQuery.trim().toLowerCase();
  const filteredSessions = normalizedQuery
    ? sessions.filter((s) => {
        const titleMatch = (s.title ?? '').toLowerCase().includes(normalizedQuery);
        const idMatch = s.sessionId.toLowerCase().includes(normalizedQuery);
        const cwdMatch = (s.cwd ?? '').toLowerCase().includes(normalizedQuery);
        return titleMatch || idMatch || cwdMatch;
      })
    : sessions;

  const boundSessionInfo = sessions.find((s) => s.sessionId === state.masterAgent.sessionId);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveNotice(null);
    try {
      const watchedInstruments = watchedText
        .split(/[,\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      await autopilotApi.updateConfig({
        environment,
        defaultIntervalSec: Number(defaultIntervalSec),
        minIntervalSec: Number(minIntervalSec),
        maxIntervalSec: Number(maxIntervalSec),
        coalesceWindowMs: Number(coalesceWindowMs),
        compactionWarnRatio: Math.min(0.95, Math.max(0.4, Number(warnRatioPct) / 100)),
        compactionCriticalRatio: Math.min(0.98, Math.max(0.5, Number(critRatioPct) / 100)),
        resetTimerOnActiveTurn: resetOnTurn,
        watchedInstruments,
        customUserPrompt: customPrompt,
      });
      setSaveNotice('配置与自定义提示词已保存并即时生效。');
      await onRefresh();
    } catch (err) {
      setSaveNotice(`保存失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <>
      {/* 1. Independent Read-Only OKX Token File */}
      <form className="okx-ap-card" onSubmit={handleSaveTokenFilePath}>
        <h4 className="okx-ap-section-title">
          <span>1. 独立只读 OKX 令牌文件（自行本地编辑，永不经网页传明文密钥）</span>
          <span className={`okx-ap-badge ${state.credentials.configured ? 'okx-ap-badge-ok' : 'okx-ap-badge-warn'}`}>
            {state.credentials.configured
              ? `已加载 (${state.credentials.maskedApiKey ?? '****'})`
              : state.credentials.status}
          </span>
        </h4>
        <p className="okx-ap-muted" style={{ marginTop: 0 }}>
          插件仅读取本地独立 JSON 令牌文件（格式 <code>{'{ "apiKey", "secretKey", "passphrase" }'}</code>），建议仅赋予 OKX 只读权限；编辑保存后点击「重新加载令牌文件」即可热生效。
        </p>
        <div className="okx-ap-form-row">
          <div className="okx-ap-field" style={{ flex: 1, minWidth: 280 }}>
            <label>令牌文件路径（支持 ~ 主目录、绝对路径，或通过环境变量 OKX_AUTOPILOT_CREDENTIALS_FILE 覆盖）</label>
            <input
              className="okx-ap-input"
              value={credentialsFilePath}
              onChange={(e) => setCredentialsFilePath(e.target.value)}
              placeholder="~/.okx-autopilot/okx-readonly.credentials.json"
            />
          </div>
          <button type="submit" className="okx-ap-btn okx-ap-btn-primary">保存路径并加载</button>
          <button type="button" className="okx-ap-btn" onClick={() => void handleReloadTokenFile()}>重新加载令牌文件</button>
          {state.credentials.status === 'file_not_found' && (
            <button type="button" className="okx-ap-btn" onClick={() => void handleInitTemplate()}>生成空白模板</button>
          )}
          <button type="button" className="okx-ap-btn" onClick={() => void handleTestCreds()}>测试只读连通</button>
        </div>
        <div className="okx-ap-muted" style={{ marginTop: 8 }}>
          实际解析路径：<code>{state.credentials.resolvedPath}</code>
        </div>
        {state.credentials.error && !state.credentials.configured && (
          <div className="okx-ap-badge-warn okx-ap-feedback">
            {state.credentials.error}
          </div>
        )}
        {credMessage && <div className="okx-ap-muted okx-ap-feedback">{credMessage}</div>}
        {testResult && (
          <div className={`${testResult.ok ? 'okx-ap-badge-ok' : 'okx-ap-badge-err'} okx-ap-feedback`}>
            {testResult.message} ({testResult.latencyMs}ms)
            {testResult.ok && ` · 总权益 ${testResult.totalEqUsdt?.toFixed(2)} USDT · 持仓 ${testResult.positionsCount} · 挂单 ${testResult.openOrdersCount}`}
          </div>
        )}
      </form>

      {/* 2. Global Singleton Master Session Binding */}
      <div className="okx-ap-card">
        <h4 className="okx-ap-section-title">
          <span>2. 全局唯一主交易 Session 绑定</span>
          <span className="okx-ap-badge">
            {state.masterAgent.sessionId
              ? `${boundSessionInfo?.title ? `${boundSessionInfo.title} · ` : ''}${state.masterAgent.sessionId}`
              : '未绑定'}
          </span>
        </h4>
        <p className="okx-ap-muted" style={{ marginTop: 0 }}>
          定时唤醒、事件触发投递、精确挂单提示词仅作用于这一个主 Session；其派生的子 Agent 自动屏蔽全部 OKX 写操作工具，下单权唯一收口在主 Agent。
        </p>

        <div className="okx-ap-form-row">
          <div className="okx-ap-field" style={{ flex: 1, minWidth: 260 }}>
            <label>搜索会话（支持按标题 Title、Session ID 或工作目录实时检索）</label>
            <input
              className="okx-ap-input"
              value={sessionQuery}
              onChange={(e) => setSessionQuery(e.target.value)}
              placeholder="输入会话标题关键词、Session ID 或目录路径..."
            />
          </div>
          <button type="button" className="okx-ap-btn" disabled={loadingSessions} onClick={() => void loadSessions()}>
            {loadingSessions ? '刷新中...' : '刷新列表'}
          </button>
          {state.masterAgent.sessionId && (
            <button type="button" className="okx-ap-btn okx-ap-btn-warn" onClick={() => void handleBindSession(null)}>
              解绑当前主会话
            </button>
          )}
          <button type="button" className="okx-ap-btn okx-ap-btn-primary" onClick={() => void handleCreateSession()}>
            + 新建专属交易 Session
          </button>
        </div>

        <div className="okx-ap-session-list">
          {filteredSessions.length === 0 ? (
            <div className="okx-ap-session-row">
              <span className="okx-ap-muted">
                {sessions.length === 0
                  ? '暂无可绑定的会话，可点击「+ 新建专属交易 Session」。'
                  : `未找到匹配 "${sessionQuery}" 的会话（共 ${sessions.length} 个会话）。`}
              </span>
            </div>
          ) : (
            filteredSessions.map((s) => (
              <div
                key={s.sessionId}
                className={`okx-ap-session-row ${s.isMaster ? 'okx-ap-session-row-active' : ''}`}
              >
                <div className="okx-ap-session-meta">
                  <div className="okx-ap-session-title">
                    <span>{s.title || '（未命名会话）'}</span>
                    {s.isMaster && <span className="okx-ap-badge okx-ap-badge-ok">当前主交易会话</span>}
                    {s.running && <span className="okx-ap-badge okx-ap-badge-warn">运行中</span>}
                  </div>
                  <div className="okx-ap-session-sub">
                    <span className="okx-ap-mono">ID: {s.sessionId}</span>
                    {s.updatedAt > 0 && <span>更新: {new Date(s.updatedAt).toLocaleString()}</span>}
                    {s.cwd && <span className="okx-ap-mono">{s.cwd}</span>}
                  </div>
                </div>
                <div className="okx-ap-controls">
                  {s.isMaster ? (
                    <button
                      type="button"
                      className="okx-ap-btn okx-ap-btn-warn"
                      onClick={() => void handleBindSession(null)}
                    >
                      解绑
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="okx-ap-btn okx-ap-btn-primary"
                      onClick={() => void handleBindSession(s.sessionId)}
                    >
                      绑定为主会话
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* 3. Heartbeat, Compaction & Prompt Settings */}
      <form className="okx-ap-card" onSubmit={handleSaveConfig}>
        <h4 className="okx-ap-section-title">3. 心跳范围、压缩阈值与自定义交易纪律</h4>
        <div className="okx-ap-form-row">
          <div className="okx-ap-field">
            <label>OKX 监听环境</label>
            <select className="okx-ap-select" value={environment} onChange={(e) => setEnvironment(e.target.value as OkxEnvironment)}>
              <option value="live">实盘 (LIVE)</option>
              <option value="demo">模拟盘 (DEMO)</option>
            </select>
          </div>
          <div className="okx-ap-field">
            <label>默认巡检间隔 (秒)</label>
            <input className="okx-ap-input" type="number" value={defaultIntervalSec} onChange={(e) => setDefaultIntervalSec(e.target.value)} />
          </div>
          <div className="okx-ap-field">
            <label>最小允许间隔 (秒)</label>
            <input className="okx-ap-input" type="number" value={minIntervalSec} onChange={(e) => setMinIntervalSec(e.target.value)} />
          </div>
          <div className="okx-ap-field">
            <label>最大允许间隔 (秒)</label>
            <input className="okx-ap-input" type="number" value={maxIntervalSec} onChange={(e) => setMaxIntervalSec(e.target.value)} />
          </div>
          <div className="okx-ap-field">
            <label>事件聚合窗口 (ms)</label>
            <input className="okx-ap-input" type="number" value={coalesceWindowMs} onChange={(e) => setCoalesceWindowMs(e.target.value)} />
          </div>
          <div className="okx-ap-field">
            <label>压缩协商阈值 (%)</label>
            <input className="okx-ap-input" type="number" min={40} max={95} value={warnRatioPct} onChange={(e) => setWarnRatioPct(e.target.value)} />
          </div>
          <div className="okx-ap-field">
            <label>压缩高危红线 (%)</label>
            <input className="okx-ap-input" type="number" min={50} max={98} value={critRatioPct} onChange={(e) => setCritRatioPct(e.target.value)} />
          </div>
        </div>

        <div className="okx-ap-form-row" style={{ marginTop: 10 }}>
          <div className="okx-ap-field" style={{ flex: 1 }}>
            <label>常驻 Public WS 关注标的（逗号分隔）</label>
            <input className="okx-ap-input" value={watchedText} onChange={(e) => setWatchedText(e.target.value)} />
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, paddingBottom: 6 }}>
            <input type="checkbox" checked={resetOnTurn} onChange={(e) => setResetOnTurn(e.target.checked)} />
            主 Agent 活跃工作结束后自动顺延下次定时巡检
          </label>
        </div>

        <div className="okx-ap-field" style={{ marginTop: 12 }}>
          <label>用户自定义交易纪律（实时追加到主交易 Session 系统提示词末尾）</label>
          <textarea
            className="okx-ap-textarea"
            value={customPrompt}
            onChange={(e) => setCustomPrompt(e.target.value)}
            placeholder="例如：仅交易 BTC/ETH/SOL；单笔止损不超过总权益 2%；最大杠杆 5x；严禁浮亏逆势加仓..."
          />
        </div>

        <div className="okx-ap-controls" style={{ marginTop: 12 }}>
          <button type="submit" className="okx-ap-btn okx-ap-btn-primary">保存配置与提示词</button>
          {saveNotice && <span className="okx-ap-muted">{saveNotice}</span>}
        </div>
      </form>

      {/* Built-in Prompt Read-Only Preview */}
      <div className="okx-ap-card">
        <h4 className="okx-ap-section-title">内置主交易 Session 精确挂单提示词预览（只读）</h4>
        <pre className="okx-ap-pre">{state.builtInPromptPreview}</pre>
      </div>
    </>
  );
};
