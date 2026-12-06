const STYLE_ELEMENT_ID = 'dsh-okx-autopilot-styles';

export const AUTOPILOT_CSS = `
.okx-ap-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: var(--dsw-alias-bg-base, #0f1115);
  color: var(--dsw-alias-label-primary, #e6edf3);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 13px;
}

.okx-ap-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 18px;
  background: var(--dsw-alias-bg-layer-1, #161b22);
  border-bottom: 1px solid var(--dsw-alias-border-l1, #2a303c);
}

.okx-ap-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
}

.okx-ap-title {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.2px;
}

.okx-ap-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--dsw-alias-border-l1, #2a303c);
  background: var(--dsw-alias-bg-layer-2, #1f2633);
}

.okx-ap-badge-live {
  color: var(--dsw-alias-state-error-primary, #f85149);
  border-color: var(--dsw-alias-state-error-primary, #f85149);
}

.okx-ap-badge-demo {
  color: var(--dsw-alias-state-warn-primary, #d29922);
  border-color: var(--dsw-alias-state-warn-primary, #d29922);
}

.okx-ap-badge-ok {
  color: var(--dsw-alias-state-success-primary, #3fb950);
}

.okx-ap-badge-warn {
  color: var(--dsw-alias-state-warn-primary, #d29922);
}

.okx-ap-badge-err {
  color: var(--dsw-alias-state-error-primary, #f85149);
}

.okx-ap-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  background: var(--dsw-alias-state-idle-primary, #7d8590);
}

.okx-ap-dot-ok { background: var(--dsw-alias-state-success-primary, #3fb950); }
.okx-ap-dot-warn { background: var(--dsw-alias-state-warn-primary, #d29922); }
.okx-ap-dot-err { background: var(--dsw-alias-state-error-primary, #f85149); }

.okx-ap-status-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.okx-ap-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.okx-ap-btn {
  cursor: pointer;
  padding: 5px 11px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  border: 1px solid var(--dsw-alias-border-l2, #384152);
  background: var(--dsw-alias-bg-layer-2, #1f2633);
  color: var(--dsw-alias-label-primary, #e6edf3);
  transition: opacity 0.15s ease;
}

.okx-ap-btn:hover { opacity: 0.88; }
.okx-ap-btn:disabled { opacity: 0.45; cursor: not-allowed; }

.okx-ap-btn-primary {
  background: var(--dsw-alias-brand-primary, #2f81f7);
  border-color: var(--dsw-alias-brand-primary, #2f81f7);
  color: #fff;
}

.okx-ap-btn-warn {
  border-color: var(--dsw-alias-state-warn-primary, #d29922);
  color: var(--dsw-alias-state-warn-primary, #d29922);
}

.okx-ap-btn-danger {
  border-color: var(--dsw-alias-state-error-primary, #f85149);
  color: var(--dsw-alias-state-error-primary, #f85149);
}

.okx-ap-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 18px;
  background: var(--dsw-alias-bg-layer-1, #161b22);
  border-bottom: 1px solid var(--dsw-alias-border-l1, #2a303c);
}

.okx-ap-tab {
  cursor: pointer;
  padding: 10px 14px;
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #8b949e);
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
}

.okx-ap-tab-active {
  color: var(--dsw-alias-label-primary, #e6edf3);
  border-bottom-color: var(--dsw-alias-brand-primary, #2f81f7);
}

.okx-ap-body {
  flex: 1;
  overflow-y: auto;
  padding: 16px 18px 28px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.okx-ap-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
}

.okx-ap-card {
  background: var(--dsw-alias-bg-layer-1, #161b22);
  border: 1px solid var(--dsw-alias-border-l1, #2a303c);
  border-radius: 8px;
  padding: 12px 14px;
}

.okx-ap-card-label {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #8b949e);
  margin-bottom: 6px;
}

.okx-ap-card-val {
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.okx-ap-section-title {
  font-size: 13px;
  font-weight: 600;
  margin: 0 0 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.okx-ap-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.okx-ap-table th,
.okx-ap-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, #2a303c);
}

.okx-ap-table th {
  color: var(--dsw-alias-label-secondary, #8b949e);
  font-weight: 500;
  font-size: 11px;
}

.okx-ap-input,
.okx-ap-select,
.okx-ap-textarea {
  background: var(--dsw-alias-bg-layer-2, #1f2633);
  border: 1px solid var(--dsw-alias-border-l2, #384152);
  color: var(--dsw-alias-label-primary, #e6edf3);
  border-radius: 6px;
  padding: 6px 9px;
  font-size: 12px;
  box-sizing: border-box;
}

.okx-ap-textarea {
  width: 100%;
  min-height: 110px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  resize: vertical;
}

.okx-ap-form-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-end;
}

.okx-ap-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 120px;
}

.okx-ap-field label {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #8b949e);
}

.okx-ap-muted {
  color: var(--dsw-alias-label-secondary, #8b949e);
  font-size: 12px;
}

.okx-ap-dock {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, #161b22);
  border: 1px solid var(--dsw-alias-border-l1, #2a303c);
  font-size: 12px;
  color: var(--dsw-alias-label-primary, #e6edf3);
}

.okx-ap-dock-left,
.okx-ap-dock-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.okx-ap-bar {
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, #1f2633);
  overflow: hidden;
  width: 96px;
}

.okx-ap-bar-fill {
  height: 100%;
  background: var(--dsw-alias-brand-primary, #2f81f7);
  transition: width 0.25s ease;
}

.okx-ap-pre {
  background: var(--dsw-alias-bg-base, #0f1115);
  border: 1px solid var(--dsw-alias-border-l1, #2a303c);
  border-radius: 6px;
  padding: 10px 12px;
  max-height: 280px;
  overflow: auto;
  white-space: pre-wrap;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, #8b949e);
}
`;

export function mountAutopilotStyles(): () => void {
  if (typeof document === 'undefined') return () => {};
  let el = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ELEMENT_ID;
    el.textContent = AUTOPILOT_CSS;
    document.head.appendChild(el);
  }
  return () => {
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    if (existing) existing.remove();
  };
}
