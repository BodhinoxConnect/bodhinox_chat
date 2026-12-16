'use client';

// Conversations with a missed call that nobody returned, for the mark in the conversation list (v2.0-d).
// Call rows have no realtime event: read on mount, on focus and once a minute while the tab is visible.
import { useEffect, useState } from 'react';

import { authFetch } from '@/lib/auth/client';
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';

export const MISSED_REFRESH_MS = 60_000;
const NONE: ReadonlySet<string> = new Set();

export interface MissedCallDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Calls `run` on window focus; returns how to stop. */
  onFocus: (run: () => void) => () => void;
  /** Calls `run` every MISSED_REFRESH_MS; returns how to stop. */
  every: (run: () => void) => () => void;
}

const browserDeps: MissedCallDeps = {
  fetch: authFetch,
  onFocus: (run) => {
    window.addEventListener('focus', run);
    return () => window.removeEventListener('focus', run);
  },
  every: (run) => {
    const timer = window.setInterval(() => { if (!document.hidden) run(); }, MISSED_REFRESH_MS);
    return () => window.clearInterval(timer);
  },
};

/** Starts the reads and returns how to stop. Does nothing while calling is off; a failed read reports nothing, so the last set stays. */
export function watchMissedCalls(onChange: (ids: ReadonlySet<string>) => void, deps: MissedCallDeps = browserDeps): () => void {
  if (!callingPublicEnabled()) return () => {};
  let stopped = false;
  const read = async () => {
    try {
      const res = await deps.fetch('/api/calls/missed', { cache: 'no-store' });
      const body = res.ok ? ((await res.json()) as { conversation_ids?: string[] }) : null;
      if (!stopped && Array.isArray(body?.conversation_ids)) onChange(new Set(body.conversation_ids));
    } catch {
      // An extra: the last marks stay.
    }
  };
  void read();
  const stops = [deps.onFocus(() => void read()), deps.every(() => void read())];
  return () => {
    stopped = true;
    for (const stop of stops) stop();
  };
}

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((id) => b.has(id));

/** `enabled: false` for a list that shows no WhatsApp chats. */
export function useMissedCallConversations(enabled = true): ReadonlySet<string> {
  const [missed, setMissed] = useState<ReadonlySet<string>>(NONE);
  useEffect(() => {
    if (!enabled) return;
    // The same set keeps its identity, so an unchanged read does not redraw the list.
    return watchMissedCalls((ids) => setMissed((current) => (sameIds(current, ids) ? current : ids)));
  }, [enabled]);
  return missed;
}
