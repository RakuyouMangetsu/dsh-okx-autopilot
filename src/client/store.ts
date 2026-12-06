import { useEffect, useState } from 'react';
import type { AutopilotDashboardState } from '../shared/types.js';
import { autopilotApi } from './api.js';

// ============================================================================
// Shared Client State Store (Single SSE connection shared across all UI Slots)
// ============================================================================

interface StoreSnapshot {
  readonly state: AutopilotDashboardState | null;
  readonly loading: boolean;
  readonly error: string | null;
}

class ClientAutopilotStore {
  private current: StoreSnapshot = { state: null, loading: true, error: null };
  private listeners = new Set<() => void>();
  private unsubscribeStream: (() => void) | null = null;

  getSnapshot(): StoreSnapshot {
    return this.current;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      this.connect();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.disconnect();
      }
    };
  }

  async refresh(): Promise<void> {
    try {
      const data = await autopilotApi.getState();
      this.set({ state: data, loading: false, error: null });
    } catch (err) {
      this.set({
        ...this.current,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private connect(): void {
    void this.refresh();
    this.unsubscribeStream = autopilotApi.subscribeStream(
      (data) => {
        this.set({ state: data, loading: false, error: null });
      },
      (err) => {
        if (!this.current.state) {
          this.set({ ...this.current, error: err });
        }
      },
    );
  }

  private disconnect(): void {
    if (this.unsubscribeStream) {
      this.unsubscribeStream();
      this.unsubscribeStream = null;
    }
  }

  private set(next: StoreSnapshot): void {
    this.current = next;
    for (const fn of this.listeners) {
      fn();
    }
  }
}

export const sharedClientStore = new ClientAutopilotStore();

export function useAutopilotState(): StoreSnapshot & { readonly refresh: () => Promise<void> } {
  const [snap, setSnap] = useState<StoreSnapshot>(() => sharedClientStore.getSnapshot());

  useEffect(() => {
    setSnap(sharedClientStore.getSnapshot());
    return sharedClientStore.subscribe(() => {
      setSnap(sharedClientStore.getSnapshot());
    });
  }, []);

  return {
    ...snap,
    refresh: () => sharedClientStore.refresh(),
  };
}

/**
 * 1-second local clock hook for live countdown rendering in DockBar & Dashboard.
 */
export function useNowMs(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function formatCountdown(targetMs: number | null, nowMs: number): string {
  if (targetMs === null) return '--:--';
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}
