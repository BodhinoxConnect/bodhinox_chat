'use client';

// The workspace's Instagram accounts for pickers, the inbox and settings. Reads
// GET /api/instagram/status (any member, never a token). Mounted components
// share one in-flight request and its result for 30 seconds at most, so the
// inbox list, thread header and sidebar do not each fetch it. Disconnected
// accounts are included unless `connectedOnly` is set: their chats stay listed.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { authFetch } from '@/lib/auth/client';

export interface InstagramAccountOption {
  id: string;
  username: string | null;
  status: string;
  /** `@username`, else the account's name or Instagram id. */
  label: string;
  /** false: this member may not use it, so the report filters leave it out. */
  accessible?: false;
}

interface StatusAccount { id: string; username: string | null; name: string | null; igUserId: string; status: string; accessible?: boolean }

const SHARE_MS = 30_000;
let cached: Promise<unknown> | null = null;
let cachedAt = 0;

export function toAccountOptions(json: unknown): InstagramAccountOption[] {
  const body = json as { enabled?: boolean; accounts?: StatusAccount[] } | null;
  if (!body?.enabled || !Array.isArray(body.accounts)) return [];
  return body.accounts.map((a) => ({
    id: a.id,
    username: a.username,
    status: a.status,
    label: a.username ? `@${a.username}` : a.name ?? a.igUserId,
    ...(a.accessible === false && { accessible: false as const }),
  }));
}

/** The shared GET /api/instagram/status body (null on failure). */
export function loadInstagramStatus(): Promise<unknown> {
  if (!cached || Date.now() - cachedAt > SHARE_MS) {
    cachedAt = Date.now();
    const asked: Promise<unknown> = authFetch('/api/instagram/status', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      // A failure is not kept: the next one to ask tries again.
      .then((json) => {
        if (json === null && cached === asked) cached = null;
        return json;
      });
    cached = asked;
  }
  return cached;
}

/** v2.4-h: true when the status says accountInsightsEnabled (IG_INSIGHTS_ENABLED); from the same shared request. */
export function useAccountInsightsEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let live = true;
    void loadInstagramStatus().then((json) => {
      if (live) setEnabled((json as { accountInsightsEnabled?: unknown } | null)?.accountInsightsEnabled === true);
    });
    return () => {
      live = false;
    };
  }, []);
  return enabled;
}

/** The accounts and whether they could be read, for a screen that must tell "none" from "not known". */
export function useInstagramAccountsState(): { accounts: InstagramAccountOption[]; state: 'loading' | 'ready' | 'failed'; retry: () => void } {
  const [read, setRead] = useState<{ accounts: InstagramAccountOption[]; state: 'loading' | 'ready' | 'failed' }>({ accounts: [], state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void loadInstagramStatus().then((json) => {
      if (live) setRead({ accounts: toAccountOptions(json), state: json === null ? 'failed' : 'ready' });
    });
    return () => {
      live = false;
    };
  }, [attempt]);
  const retry = useCallback(() => {
    setRead({ accounts: [], state: 'loading' });
    setAttempt((n) => n + 1);
  }, []);
  return { ...read, retry };
}

/** Empty while loading, while Instagram is off and on failure. */
export function useInstagramAccounts(options: { connectedOnly?: boolean } = {}): InstagramAccountOption[] {
  const { accounts } = useInstagramAccountsState();
  const connectedOnly = options.connectedOnly === true;
  return useMemo(
    () => (connectedOnly ? accounts.filter((a) => a.status !== 'disconnected') : accounts),
    [accounts, connectedOnly]
  );
}
