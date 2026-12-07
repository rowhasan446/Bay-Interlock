import { useEffect, useRef } from 'react';
import { api, API_BASE } from '../lib/api';
import type { AuditRow, ConnectionState, JunctionView } from '../lib/types';

interface Handlers {
  onSnapshot: (view: JunctionView) => void;
  onAudit: (rows: AuditRow[]) => void;
  onConnection: (state: ConnectionState) => void;
}

const POLL_MS = 2000;
/** The server pushes a snapshot every second; silence longer than this means the stream is dead. */
const STALE_MS = 4000;
const RECONNECT_MS = 3000;

/**
 * Live junction state over Server-Sent Events.
 *
 * A proxy can keep a dead stream open without ever erroring, so we also run a
 * watchdog on the 1 s heartbeat snapshots. While the stream is down we poll the
 * REST endpoint (the screen keeps updating, or shows "offline" if that fails
 * too) and keep trying to reopen the stream.
 */
export function useJunctionStream(junctionId: string | null, handlers: Handlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    if (!junctionId) return;
    let closed = false;
    let es: EventSource | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let lastMessageAt = Date.now();

    const stopPolling = () => {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    };
    const poll = async () => {
      try {
        const view = await api.getJunction(junctionId);
        if (closed) return;
        ref.current.onSnapshot(view);
        ref.current.onConnection('polling');
      } catch {
        if (!closed) ref.current.onConnection('offline');
      }
    };
    const startPolling = () => {
      if (pollTimer) return;
      void poll();
      pollTimer = setInterval(poll, POLL_MS);
    };

    const connect = () => {
      if (closed) return;
      es?.close();
      lastMessageAt = Date.now();
      const source = new EventSource(`${API_BASE}/junctions/${encodeURIComponent(junctionId)}/stream`);
      es = source;
      source.addEventListener('snapshot', (e) => {
        lastMessageAt = Date.now();
        stopPolling();
        ref.current.onConnection('live');
        ref.current.onSnapshot(JSON.parse((e as MessageEvent).data));
      });
      source.addEventListener('audit', (e) => {
        lastMessageAt = Date.now();
        ref.current.onAudit(JSON.parse((e as MessageEvent).data));
      });
      source.addEventListener('error', () => {
        if (!closed) startPolling();
      });
    };

    const watchdog = setInterval(() => {
      if (closed || Date.now() - lastMessageAt < STALE_MS) return;
      // Dead or silent stream: poll meanwhile and reopen it.
      es?.close();
      es = null;
      startPolling();
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, RECONNECT_MS);
      }
    }, 1000);

    ref.current.onConnection('connecting');
    connect();

    return () => {
      closed = true;
      clearInterval(watchdog);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      stopPolling();
      es?.close();
    };
  }, [junctionId]);
}
