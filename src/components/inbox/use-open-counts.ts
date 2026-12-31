'use client';

// A03 (207): how many open chats each member has, beside the names in the assign menus (GET /api/inbox/open-counts).
// Asked each time a menu opens. Without an answer the menu shows only the names, as before.
import { useCallback, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';

export interface OpenCount { open: number; limit: number | null }

/** The members of an open-counts answer; anything malformed is left out. */
export function parseOpenCounts(body: unknown): Map<string, OpenCount> {
  const members = (body as { members?: unknown } | null)?.members;
  const out = new Map<string, OpenCount>();
  if (!Array.isArray(members)) return out;
  for (const row of members as { user_id?: unknown; open?: unknown; limit?: unknown }[])
    if (typeof row?.user_id === 'string' && typeof row.open === 'number')
      out.set(row.user_id, { open: row.open, limit: typeof row.limit === 'number' ? row.limit : null });
  return out;
}

/** `load` goes on the menu's onOpenChange; `textOf` gives "12 open" or "12 of 20 open", null while not known. */
export function useOpenCounts(enabled: boolean): { load: (menuOpen: boolean) => void; textOf: (memberId: string) => string | null } {
  const t = useTranslations('FindTools.counts');
  const [counts, setCounts] = useState<Map<string, OpenCount> | null>(null);
  const asked = useRef(0);
  const load = useCallback((menuOpen: boolean) => {
    if (!menuOpen || !enabled) return;
    const id = ++asked.current;
    void authFetch('/api/inbox/open-counts', { cache: 'no-store' })
      .then(async (res) => (res.ok ? parseOpenCounts(await res.json()) : null))
      .catch(() => null)
      .then((next) => {
        if (id === asked.current) setCounts(next);
      });
  }, [enabled]);
  const textOf = useCallback((memberId: string) => {
    const count = enabled ? counts?.get(memberId) : undefined;
    if (!count) return null;
    // As text: ordinary digits in every language.
    return count.limit === null ? t('open', { open: String(count.open) }) : t('openOfLimit', { open: String(count.open), limit: String(count.limit) });
  }, [enabled, counts, t]);
  return { load, textOf };
}
