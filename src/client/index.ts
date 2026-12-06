import React from 'react';
import type {
  ClientContext,
  ClientLayoutService,
  ClientSlotsService,
  ClientUiWorkspaceService,
} from '../shared/dsh-contracts.js';
import { TradingDockBar } from './dock/TradingDockBar.js';
import { AutopilotDashboard } from './panel/AutopilotDashboard.js';
import { useAutopilotState } from './store.js';
import { mountAutopilotStyles } from './styles.js';

// ============================================================================
// DeepSeek Harness Cordis Client Plugin Entry: `dsh-okx-autopilot`
// Registers:
//   1. `sidebar.panellist`           -> Global sidebar navigation icon
//   2. `main` (key='okx-autopilot')  -> Full-screen Trading Cockpit Dashboard
//   3. `conversation.input.dock`     -> Companion status dock on Master Session
//   4. `sidebar.session.row.trailing`-> Badge marking the Master Session row
// ============================================================================

export const name = 'okx-autopilot-client';
export const PANEL_ID = 'okx-autopilot';

const SidebarPanelIcon: React.FC<{ readonly size?: number; readonly active?: boolean }> = ({
  size = 18,
  active = false,
}) =>
  React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: active ? 'var(--dsw-alias-brand-primary, currentColor)' : 'currentColor',
      strokeWidth: 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    React.createElement('path', { d: 'M3 17l6-6 4 4 8-8' }),
    React.createElement('path', { d: 'M17 7h4v4' }),
  );

const SessionRowBadge: React.FC<{ readonly sessionId?: string }> = ({ sessionId }) => {
  const { state } = useAutopilotState();
  if (!state || !sessionId || state.config.masterSessionId !== sessionId) {
    return null;
  }
  return React.createElement(
    'span',
    {
      title: state.config.paused ? 'OKX 主交易会话（已暂停）' : 'OKX 主交易会话（哨兵运行中）',
      style: {
        display: 'inline-block',
        width: 8,
        height: 8,
        borderRadius: '50%',
        background: state.config.paused
          ? 'var(--dsw-alias-state-warn-primary, #d29922)'
          : 'var(--dsw-alias-state-success-primary, #3fb950)',
      },
    },
  );
};

export function apply(ctx: ClientContext): void {
  const slots = ctx.slots ?? ctx.get<ClientSlotsService>('slots');
  const layout = ctx.layout ?? ctx.get<ClientLayoutService>('layout');
  const uiWorkspace = ctx.uiWorkspace ?? ctx.get<ClientUiWorkspaceService>('uiWorkspace');

  ctx.effect(() => {
    const unmountStyles = mountAutopilotStyles();
    const disposers: Array<() => void> = [unmountStyles];

    if (slots) {
      // 1. Global sidebar panel icon (maps to `main` key='okx-autopilot')
      disposers.push(
        slots.register('sidebar.panellist', {
          id: PANEL_ID,
          order: 30,
          label: 'OKX Autopilot',
          render: (props: { size?: number; active?: boolean }) =>
            React.createElement(SidebarPanelIcon, props),
        }),
      );

      // 2. Full-screen Trading Cockpit Dashboard
      disposers.push(
        slots.register('main', {
          key: PANEL_ID,
          render: () =>
            React.createElement(AutopilotDashboard, {
              onOpenMasterSession: (sessionId: string) => {
                uiWorkspace?.openSession({ kind: 'session', sessionId });
                layout?.selectPanel('conversation');
              },
            }),
        }),
      );

      // 3. Companion dock bar above composer on the Master Trading Session
      disposers.push(
        slots.register('conversation.input.dock', {
          id: 'okx-autopilot-dock',
          order: 5,
          label: 'OKX Autopilot',
          render: (props: { sessionId?: string }) =>
            React.createElement(TradingDockBar, {
              sessionId: props?.sessionId,
              onOpenDashboard: () => layout?.selectPanel(PANEL_ID),
            }),
        }),
      );

      // 4. Non-interactive status indicator on the Master Session sidebar row
      disposers.push(
        slots.register('sidebar.session.row.trailing', {
          id: 'okx-autopilot-master-badge',
          order: 10,
          render: (props: { sessionId?: string }) =>
            React.createElement(SessionRowBadge, { sessionId: props?.sessionId }),
        }),
      );
    }

    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // Ignore teardown errors
        }
      }
    };
  });
}

export default {
  name,
  apply,
};
