const STYLE_ELEMENT_ID = 'dsh-okx-autopilot-styles';

export const AUTOPILOT_CSS = `
.okx-ap-root,
.okx-ap-dock {
  --okx-fs-base: clamp(12px, calc(var(--dsh-content-font-size, 14px) * 0.86), 14.5px);
  --okx-fs-xs: clamp(10.5px, calc(var(--okx-fs-base) * 0.85), 12px);
  --okx-fs-sm: clamp(11.5px, calc(var(--okx-fs-base) * 0.92), 13px);
  --okx-fs-md: var(--okx-fs-base);
  --okx-fs-lg: clamp(13.5px, calc(var(--okx-fs-base) * 1.1), 16px);
  --okx-fs-xl: clamp(15.5px, calc(var(--okx-fs-base) * 1.26), 19px);
  --okx-fs-code: clamp(11px, calc(var(--dsh-code-font-size, 11.5px) + 0.5px), 13px);
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: var(--okx-fs-md);
  line-height: 1.45;
  color: var(--dsw-alias-label-primary, #e6edf3);
}

.okx-ap-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: var(--dsw-alias-bg-base, #151517);
}

.okx-ap-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 16px;
  background: var(--dsw-alias-bg-layer-1, #232324);
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
}

.okx-ap-title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.okx-ap-title {
  font-size: var(--okx-fs-lg);
  font-weight: 600;
  letter-spacing: 0.2px;
  color: var(--dsw-alias-label-primary, #e6edf3);
}

.okx-ap-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: var(--okx-fs-xs);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  color: var(--dsw-alias-label-primary, #e6edf3);
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  background: var(--dsw-alias-bg-layer-2, #2c2c2e);
}

.okx-ap-badge-live {
  color: var(--dsw-alias-state-error-primary, #f25a5a);
  border-color: var(--dsw-alias-state-error-primary, #f25a5a);
}

.okx-ap-badge-demo {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary, #f59e0b));
  border-color: var(--dsw-alias-state-warn-primary, #f59e0b);
}

.okx-ap-badge-ok {
  color: var(--dsw-alias-state-success-primary, #22c55e);
}

.okx-ap-badge-warn {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary, #f59e0b));
}

.okx-ap-badge-err {
  color: var(--dsw-alias-state-error-primary, #f25a5a);
}

.okx-ap-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
  flex-shrink: 0;
  background: var(--dsw-alias-state-idle-primary, #8b949e);
}

.okx-ap-dot-ok { background: var(--dsw-alias-state-success-primary, #22c55e); }
.okx-ap-dot-warn { background: var(--dsw-alias-state-warn-primary, #f59e0b); }
.okx-ap-dot-err { background: var(--dsw-alias-state-error-primary, #f25a5a); }

.okx-ap-status-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.okx-ap-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.okx-ap-btn {
  appearance: none;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: var(--dsw-radius-sm, 6px);
  font-family: inherit;
  font-size: var(--okx-fs-sm);
  font-weight: 500;
  line-height: 1.3;
  white-space: nowrap;
  flex-shrink: 0;
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-button-floating-fill, var(--dsw-alias-bg-layer-2, #2c2c2e));
  color: var(--dsw-alias-label-primary, #e6edf3);
  transition: background-color 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
}

.okx-ap-btn:hover:not(:disabled) {
  background: var(--dsw-alias-button-floating-hover, var(--dsw-alias-interactive-bg-hover-solid, #353638));
}

.okx-ap-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.okx-ap-btn-primary {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2f81f7));
  border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2f81f7));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
}

.okx-ap-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #2f81f7));
  opacity: 0.92;
}

.okx-ap-btn-warn {
  border-color: var(--dsw-alias-state-warn-primary, #f59e0b);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary, #f59e0b));
  background: var(--dsw-alias-button-floating-fill, transparent);
}

.okx-ap-btn-danger {
  border-color: var(--dsw-alias-state-error-primary, #f25a5a);
  color: var(--dsw-alias-state-error-primary, #f25a5a);
  background: var(--dsw-alias-button-floating-fill, transparent);
}

.okx-ap-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 0 16px;
  background: var(--dsw-alias-bg-layer-1, #232324);
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
}

.okx-ap-tab {
  appearance: none;
  cursor: pointer;
  padding: 8px 13px;
  font-family: inherit;
  font-size: var(--okx-fs-sm);
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #979da6);
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  transition: color 0.15s ease, border-color 0.15s ease;
}

.okx-ap-tab:hover {
  color: var(--dsw-alias-label-primary, #e6edf3);
}

.okx-ap-tab-active {
  color: var(--dsw-alias-label-primary, #e6edf3);
  border-bottom-color: var(--dsw-alias-button-info-fill, var(--dsw-alias-brand-primary, #4176e6));
  font-weight: 600;
}

.okx-ap-body {
  flex: 1;
  overflow-y: auto;
  padding: 14px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.okx-ap-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 10px;
}

.okx-ap-card {
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1, #212123));
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  border-radius: var(--dsw-radius-md, 10px);
  padding: 11px 14px;
}

.okx-ap-card-label {
  font-size: var(--okx-fs-xs);
  color: var(--dsw-alias-label-secondary, #979da6);
  margin-bottom: 4px;
}

.okx-ap-card-val {
  font-size: var(--okx-fs-xl);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, #e6edf3);
}

.okx-ap-section-title {
  font-size: var(--okx-fs-md);
  font-weight: 600;
  margin: 0 0 9px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--dsw-alias-label-primary, #e6edf3);
}

.okx-ap-table-wrap {
  width: 100%;
  overflow-x: auto;
}

.okx-ap-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--okx-fs-sm);
  font-variant-numeric: tabular-nums;
}

.okx-ap-table th,
.okx-ap-table td {
  text-align: left;
  padding: 7px 9px;
  vertical-align: top;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.1));
}

.okx-ap-table th {
  color: var(--dsw-alias-label-secondary, #979da6);
  font-weight: 500;
  font-size: var(--okx-fs-xs);
  white-space: nowrap;
}

.okx-ap-nowrap {
  white-space: nowrap;
}

.okx-ap-break {
  word-break: break-word;
  overflow-wrap: anywhere;
}

.okx-ap-input,
.okx-ap-select,
.okx-ap-textarea {
  background: var(--dsw-alias-bg-layer-2, #2c2c2e);
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.28));
  color: var(--dsw-alias-label-primary, #e6edf3);
  border-radius: var(--dsw-radius-sm, 6px);
  padding: 5px 9px;
  font-family: inherit;
  font-size: var(--okx-fs-sm);
  line-height: 1.35;
  box-sizing: border-box;
}

.okx-ap-input:focus,
.okx-ap-select:focus,
.okx-ap-textarea:focus {
  outline: none;
  border-color: var(--dsw-alias-button-info-fill, var(--dsw-alias-border-selected, #4176e6));
}

.okx-ap-textarea {
  width: 100%;
  min-height: 120px;
  font-family: var(--ds-font-family-code, Consolas, monospace);
  font-size: var(--okx-fs-code);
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
  gap: 5px;
  min-width: 130px;
}

.okx-ap-field label {
  font-size: var(--okx-fs-xs);
  color: var(--dsw-alias-label-secondary, #979da6);
}

.okx-ap-muted {
  color: var(--dsw-alias-label-secondary, #979da6);
  font-size: var(--okx-fs-sm);
}

.okx-ap-feedback {
  margin-top: 8px;
  font-size: var(--okx-fs-sm);
}

.okx-ap-dock-wrap {
  box-sizing: border-box;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px));
  max-width: var(--dsh-composer-card-max-width, 768px);
  margin: 0 auto 6px;
}

.okx-ap-dock {
  box-sizing: border-box;
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  padding: 5px 10px;
  min-height: 30px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1, #232324));
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.1));
  font-size: clamp(11px, calc(var(--dsh-content-font-size, 14px) * 0.78), 13px);
  line-height: 1.3;
  color: var(--dsw-alias-label-secondary, #979da6);
}

.okx-ap-dock strong {
  color: var(--dsw-alias-label-primary, #e6edf3);
  font-weight: 500;
}

.okx-ap-dock-left,
.okx-ap-dock-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.okx-ap-dock-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: inherit;
  font-weight: 500;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  background: var(--dsw-alias-bg-layer-2, #2c2c2e);
}

.okx-ap-dock-btn {
  appearance: none;
  cursor: pointer;
  padding: 2px 7px;
  border-radius: var(--dsw-radius-xs, 4px);
  font-family: inherit;
  font-size: inherit;
  font-weight: 500;
  line-height: 1.3;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-button-floating-fill, transparent);
  color: var(--dsw-alias-label-primary, #e6edf3);
  transition: background-color 0.15s ease, opacity 0.15s ease;
}

.okx-ap-dock-btn:hover:not(:disabled) {
  background: var(--dsw-alias-button-floating-hover, var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08)));
}

.okx-ap-dock-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.okx-ap-dock-btn-primary {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2f81f7));
  border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2f81f7));
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
}

.okx-ap-dock-btn-warn {
  border-color: var(--dsw-alias-state-warn-primary, #f59e0b);
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary, #f59e0b));
}

.okx-ap-dock-btn-danger {
  border-color: var(--dsw-alias-state-error-primary, #f25a5a);
  color: var(--dsw-alias-state-error-primary, #f25a5a);
}

.okx-ap-dock-btn-danger-armed {
  background: var(--dsw-alias-state-error-primary, #f25a5a);
  border-color: var(--dsw-alias-state-error-primary, #f25a5a);
  color: var(--dsw-alias-label-on-color, #ffffff);
}

.okx-ap-bar {
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-3, #353638);
  overflow: hidden;
  width: 96px;
}

.okx-ap-bar-fill {
  height: 100%;
  background: var(--dsw-alias-button-info-fill, #4176e6);
  transition: width 0.25s ease;
}

.okx-ap-pre {
  background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-base, #151517));
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  border-radius: var(--dsw-radius-sm, 8px);
  padding: 12px 14px;
  max-height: 320px;
  overflow: auto;
  white-space: pre-wrap;
  font-family: var(--ds-font-family-code, Consolas, monospace);
  font-size: var(--okx-fs-code);
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary, #979da6);
}

.okx-ap-session-list {
  margin-top: 10px;
  max-height: 270px;
  overflow-y: auto;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-base, #151517);
}

.okx-ap-session-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.06));
}

.okx-ap-session-row:last-child {
  border-bottom: none;
}

.okx-ap-session-row-active {
  background: var(--dsw-alias-interactive-bg-active, rgba(65, 118, 230, 0.12));
}

.okx-ap-session-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}

.okx-ap-session-title {
  font-size: var(--okx-fs-md);
  font-weight: 600;
  color: var(--dsw-alias-label-primary, #e6edf3);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.okx-ap-session-sub {
  font-size: var(--okx-fs-xs);
  color: var(--dsw-alias-label-secondary, #979da6);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.okx-ap-mono {
  font-family: var(--ds-font-family-code, Consolas, monospace);
  font-size: var(--okx-fs-xs);
}
`;

export function mountAutopilotStyles(): () => void {
  if (typeof document === 'undefined') return () => {};
  let el = document.getElementById(STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ELEMENT_ID;
    document.head.appendChild(el);
  }
  el.textContent = AUTOPILOT_CSS;
  return () => {
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    if (existing) existing.remove();
  };
}
