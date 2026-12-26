'use client';

import { useCallback, useRef, useState } from 'react';
import { createClient } from '@/lib/data/client';
import type { Notification } from '@/types';
import { ALERT_STEP, ANY_TIME, applyAlertEvent, mergeAlerts, olderThan, takePage, type AlertCursor, type AlertEvent, type AlertView } from '@/components/notifications/alert-pages';

/** The data route gives at most 1000 rows, and one is asked for more than is shown. */
const MOST = 999;
/** "Show older" reads on when nothing in a page fits the filter, but not without end. */
const PAGES_PER_CLICK = 5;

/** The alerts of the Notifications page. "all" is the page without the A03 switch: the newest 100, no older ones. */
export function useAlertList(accountId: string | null, view: AlertView) {
  const [rows, setRows] = useState<Notification[] | null>(null);
  const [next, setNext] = useState<AlertCursor | null>(null);
  // The list failed to load: what happened, then Retry (never the raw server error).
  const [error, setError] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // The same values for answers that come later than the render they were asked in.
  const now = useRef<{ rows: Notification[] | null; next: AlertCursor | null; turn: number; busy: boolean; gone: Set<string> }>(
    { rows: null, next: null, turn: 0, busy: false, gone: new Set() });

  const put = useCallback((list: Notification[] | null, cursor = now.current.next) => {
    now.current.rows = list;
    now.current.next = cursor;
    setRows(list);
    setNext(cursor);
  }, []);

  const query = useCallback((cursor: AlertCursor | null, size: number) => {
    const all = createClient().from<Notification>('notifications').select('*').eq('account_id', accountId);
    if (view === 'all') return all.order('created_at', { ascending: false }).limit(size);
    const some = view === 'archived' ? all.gt('archived_at', ANY_TIME) : all.is('archived_at', null);
    return (cursor ? some.or(olderThan(cursor)) : some)
      .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(size + 1);
  }, [accountId, view]);

  /** Without those archived here a moment ago: the answer may be older than that. */
  const kept = useCallback((list: Notification[]) => (view === 'active' ? list.filter((n) => !now.current.gone.has(n.id)) : list), [view]);

  /** Reads the list again, as far as it was open. */
  const load = useCallback(async () => {
    if (!accountId) return;
    const turn = (now.current.turn += 1);
    const size = view === 'all' ? 100 : Math.min(MOST, Math.max(ALERT_STEP, now.current.rows?.length ?? 0));
    const { data, error: failed } = await query(null, size);
    if (turn !== now.current.turn) return;
    if (failed) {
      setError(true);
      return;
    }
    setError(false);
    const page = takePage((data ?? []) as Notification[], size);
    put(kept(page.rows), page.next);
  }, [accountId, view, query, kept, put]);

  /** The next page. `id`: the first alert added that fits the filter; `more`: there are still older ones. */
  const older = useCallback(async (fits: (n: Notification) => boolean): Promise<{ id: string | null; more: boolean; failed: boolean }> => {
    const answer = (id: string | null, failed = false) => ({ id, failed, more: now.current.next !== null });
    if (now.current.busy || !now.current.next) return answer(null);
    now.current.busy = true;
    setLoadingOlder(true);
    const { turn } = now.current;
    try {
      for (let page = 0; page < PAGES_PER_CLICK && now.current.next; page += 1) {
        const { data, error: failed } = await query(now.current.next, ALERT_STEP);
        if (turn !== now.current.turn) return answer(null); // the whole list was read again meanwhile
        if (failed) return answer(null, true);
        const read = takePage((data ?? []) as Notification[], ALERT_STEP);
        const added = kept(read.rows);
        put(mergeAlerts(now.current.rows ?? [], added), read.next);
        const first = added.find(fits);
        if (first) return answer(first.id);
      }
      return answer(null);
    } finally {
      now.current.busy = false;
      setLoadingOlder(false);
    }
  }, [query, kept, put]);

  const change = useCallback((event: AlertEvent) => {
    const { rows: list, next: cursor } = now.current;
    if (list) put(applyAlertEvent(list, event, view, cursor));
    else if (event.eventType === 'INSERT' && view !== 'archived') put([event.new as Notification]);
  }, [view, put]);

  const edit = useCallback((fn: (n: Notification) => Notification) => put(now.current.rows?.map(fn) ?? null), [put]);

  /** Takes archived alerts off the screen before the server answers; `restore` puts them back when it refuses. */
  const hide = useCallback((list: Notification[]) => {
    for (const n of list) now.current.gone.add(n.id);
    put(now.current.rows?.filter((n) => !now.current.gone.has(n.id)) ?? null);
  }, [put]);
  /** The next load alone says which of them are archived (one just marked as read may not be). */
  const forget = useCallback((list: Notification[]) => { for (const n of list) now.current.gone.delete(n.id); }, []);
  const restore = useCallback((list: Notification[]) => {
    forget(list);
    put(mergeAlerts(now.current.rows ?? [], list));
  }, [forget, put]);

  return { rows, more: next !== null, error, setError, loadingOlder, load, older, change, edit, hide, forget, restore };
}
