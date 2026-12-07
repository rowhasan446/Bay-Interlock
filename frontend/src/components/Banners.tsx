import { useEffect } from 'react';
import { clock } from '../lib/format';
import type { Banner } from '../lib/store';

interface Props {
  banners: Banner[];
  offline: boolean;
  lastGoodAt: number | null;
  onDismiss: (id: string) => void;
}

const AUTO_DISMISS_MS = 9000;

export function Banners({ banners, offline, lastGoodAt, onDismiss }: Props) {
  useEffect(() => {
    const timers = banners.map((b) => setTimeout(() => onDismiss(b.id), b.lines ? AUTO_DISMISS_MS * 2 : AUTO_DISMISS_MS));
    return () => timers.forEach(clearTimeout);
  }, [banners, onDismiss]);

  if (!offline && banners.length === 0) return null;
  return (
    <div className="banners">
      {offline && (
        <div className="banner error" role="alert">
          <div className="body">
            <b>Backend unreachable</b>
            {lastGoodAt ? `Showing the last known state from ${clock(new Date(lastGoodAt).toISOString())}. ` : ''}
            Controls are disabled while we keep retrying.
          </div>
        </div>
      )}
      {banners.map((b) => (
        <div key={b.id} className={`banner ${b.kind}`} role={b.kind === 'success' ? 'status' : 'alert'}>
          <div className="body">
            <b>{b.title}</b>
            {b.message}
            {b.lines && (
              <ul>
                {b.lines.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            )}
          </div>
          <button className="x" aria-label="Dismiss" onClick={() => onDismiss(b.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
