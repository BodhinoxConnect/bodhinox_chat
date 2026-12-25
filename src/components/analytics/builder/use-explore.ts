'use client';

/**
 * The answers to a dashboard's cards. Each question is kept by what it asks and for which period, so only new questions
 * are sent, up to MAX_CARDS a request, once changes have settled. A failed question is not sent again until retry():
 * the API allows 60 requests a minute per member.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAnalyticsFilters, type ShownRange } from '@/components/analytics/insights/context';
import { rangeParams } from '@/components/analytics/range-picker';
import { reportQuery } from '@/components/analytics/shared';
import { authFetch } from '@/lib/auth/client';
import { DAY_FILTERS, MAX_CARDS, MEASURES, SOURCES } from '@/lib/analytics/explore/catalogue';
import type { CardFilter, DashboardCard } from '@/lib/analytics/explore/dashboard';
import { appliedTo } from '@/lib/analytics/explore/drill';
import type { ExploreAnswer, ExploreQuery } from '@/lib/analytics/explore/types';

export interface ExploreState {
  /**
   * By card id. The same object until another answer takes its place: while a new one is on its way the card keeps the
   * one it had, so a caller remembers which question each object answered.
   */
  answers: Record<string, ExploreAnswer>;
  range: ShownRange | null;
  loading: boolean;
  refreshing: boolean;
  error: boolean;
  updatedAt: number | null;
  retry: () => void;
}

/** The server refuses an outlook or a filter that does not apply, and only chats have a channel. */
export function queryOf(card: DashboardCard, page: readonly CardFilter[] = []): ExploreQuery {
  const { id, measures, group, split, channel, outlook } = card;
  const { where } = appliedTo(card, page);
  return {
    id, measures, group, split,
    channel: measures.every((m) => MEASURES[m].source === 'chats') ? channel : null,
    where,
    outlook: outlook && !where.some((f) => DAY_FILTERS.includes(f.group)) && measures.length === 1 && MEASURES[measures[0]].additive && !split && (group === 'time' || group === 'day'),
  };
}

/** The page's channel menu, for a question without a channel of its own whose figures all honour one. */
export function withChannel(query: ExploreQuery, channel: string): ExploreQuery {
  if (query.channel || (channel !== 'whatsapp' && channel !== 'instagram')) return query;
  return query.measures.every((m) => SOURCES[MEASURES[m].source].filtered) ? { ...query, channel } : query;
}

/** What a card asks, without who asks: two cards with the same question share one answer. */
export const questionKey = (q: ExploreQuery) => JSON.stringify([q.measures, q.group, q.split, q.channel, q.where, q.outlook]);

/** Room for the questions of one request in its address, as they are written there. */
const MAX_LENGTH = 6000;

/** The questions still to send, each once, in requests of up to MAX_CARDS. */
export function batchesOf(queries: ExploreQuery[], skip: (key: string) => boolean): { key: string; query: ExploreQuery }[][] {
  const missing = new Map<string, ExploreQuery>();
  for (const query of queries) {
    const key = questionKey(query);
    if (!skip(key)) missing.set(key, query);
  }
  const batches: { key: string; query: ExploreQuery }[][] = [];
  let length = Infinity;
  for (const [key, query] of missing) {
    const size = encodeURIComponent(JSON.stringify(query)).length;
    if (length + size > MAX_LENGTH || batches[batches.length - 1].length >= MAX_CARDS) {
      batches.push([]);
      length = 0;
    }
    batches[batches.length - 1].push({ key, query });
    length += size;
  }
  return batches;
}

/** Requests in flight at once; each one is a heavy read, and a full dashboard needs several. */
export const MAX_RUNNING = 2;

/** The batches that may go now; the rest follow as the running ones end. */
export const batchesNow = (queries: ExploreQuery[], skip: (key: string) => boolean, running: number) =>
  batchesOf(queries, skip).slice(0, Math.max(0, MAX_RUNNING - running));

/** How long the questions have to stand still before they are sent. The first ones go at once. */
const SETTLE_MS = 250;

interface Store {
  /** By period and question. */
  answers: Record<string, ExploreAnswer>;
  failed: Record<string, true>;
  ranges: Record<string, ShownRange>;
  range: ShownRange | null;
  at: number | null;
}

const EMPTY: Store = { answers: {}, failed: {}, ranges: {}, range: null, at: null };

export function useExplore(queries: ExploreQuery[], options: { compare?: boolean; enabled?: boolean } = {}): ExploreState {
  const { compare = false, enabled = true } = options;
  const { range, number, channel, setShown } = useAnalyticsFilters();
  const period = reportQuery({ ...rangeParams(range), number, compare: compare ? '1' : null });
  const asked = JSON.stringify(queries.map((q) => withChannel(q, channel)));
  const [store, setStore] = useState<Store>(EMPTY);
  /** What each card shows now. */
  const [held, setHeld] = useState<Record<string, ExploreAnswer>>({});
  /** The requests in flight, with the cache keys each one will fill. */
  const running = useRef(new Map<AbortController, string[]>());
  const started = useRef(false);
  /** The questions that were sent last: the rest of them need not settle again. */
  const sentFor = useRef('');

  useEffect(() => {
    const inflight = running.current;
    return () => {
      for (const controller of inflight.keys()) controller.abort();
      inflight.clear();
      started.current = false;
    };
  }, []);

  useEffect(() => {
    const list = enabled ? (JSON.parse(asked) as ExploreQuery[]) : [];
    const wanted = new Set(list.map((q) => `${period}|${questionKey(q)}`));
    const pending = new Set<string>();
    for (const [controller, keys] of running.current) {
      if (keys.some((key) => wanted.has(key))) keys.forEach((key) => pending.add(key));
      else {
        controller.abort();
        running.current.delete(controller);
      }
    }
    const skip = (key: string) => {
      const full = `${period}|${key}`;
      return pending.has(full) || full in store.answers || full in store.failed;
    };
    const send = () => {
      sentFor.current = `${period}|${asked}`;
      for (const batch of batchesNow(list, skip, running.current.size)) {
        started.current = true;
        const controller = new AbortController();
        running.current.set(controller, batch.map(({ key }) => `${period}|${key}`));
        // Cards go by their place in the request, which the answer echoes back.
        const cards = JSON.stringify(batch.map(({ query }, i) => ({ ...query, id: String(i) })));
        authFetch(`/api/analytics/explore?${period}&${reportQuery({ cards })}`, { cache: 'no-store', signal: controller.signal })
          .then(async (response) => {
            if (!response.ok) throw new Error('explore');
            return (await response.json()) as ShownRange & { cards: ExploreAnswer[] };
          })
          .catch(() => null)
          .then((data) => {
            if (controller.signal.aborted) return;
            running.current.delete(controller);
            setStore((s) => {
              const next: Store = { ...s, answers: { ...s.answers }, failed: { ...s.failed } };
              batch.forEach(({ key, query }, i) => {
                const answer = data?.cards.find((c) => c.id === String(i));
                if (answer) next.answers[`${period}|${key}`] = { ...answer, id: query.id };
                else next.failed[`${period}|${key}`] = true;
              });
              if (data) {
                const shown = s.ranges[period] ?? { range: data.range, previousRange: data.previousRange };
                next.ranges = { ...s.ranges, [period]: shown };
                next.range = shown;
                next.at = Date.now();
              }
              return next;
            });
          });
      }
    };
    if (!started.current || sentFor.current === `${period}|${asked}`) return send();
    const timer = setTimeout(send, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [asked, period, enabled, store.answers, store.failed]);

  const current = store.ranges[period];
  useEffect(() => {
    if (current) setShown(current);
  }, [current, setShown]);

  // Asks again for what failed; when nothing did, it is a refresh and asks for everything again.
  const retry = useCallback(() => {
    setStore((s) => {
      const good = Object.entries(s.answers).filter(([, a]) => a.status !== 'error');
      const failed = Object.keys(s.failed).length > 0 || good.length < Object.keys(s.answers).length;
      return { ...s, failed: {}, answers: failed ? Object.fromEntries(good) : {} };
    });
  }, []);

  const view = useMemo(() => {
    const answers: Record<string, ExploreAnswer> = {};
    let loading = false, refreshing = false, error = false;
    for (const query of JSON.parse(asked) as ExploreQuery[]) {
      const full = `${period}|${questionKey(query)}`;
      const fresh = store.answers[full];
      const old = held[query.id]?.status === 'error' ? undefined : held[query.id];
      // A failed question leaves the card what it had.
      const answer = fresh?.status === 'error' ? old ?? fresh : fresh ?? old;
      if (answer) answers[query.id] = answer;
      if (full in store.failed || fresh?.status === 'error') error = true;
      else if (!fresh && enabled) {
        if (answer) refreshing = true;
        else loading = true;
      }
    }
    return { answers, loading, refreshing, error };
  }, [asked, period, enabled, store, held]);

  const ids = Object.keys(view.answers);
  if (ids.length !== Object.keys(held).length || ids.some((id) => view.answers[id] !== held[id])) setHeld(view.answers);

  return { ...view, range: current ?? store.range, updatedAt: store.at, retry };
}
