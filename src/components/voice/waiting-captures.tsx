'use client';

// ca2-a /calling-agent/captures: every contact field heard in AI calls that waits for a person. A decided row stays, with Undo,
// until the page is opened again.
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ChevronLeft, CircleCheck, Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { voiceCallsShown } from '@/components/calls/call-history/call-api';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';
import type { CapturedField, WaitingCaptures as Waiting } from '@/lib/voice/captures';
import { CapturedFieldList } from './captured-field-row';

type Problem = 'off' | 'forbidden' | 'failed';
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** `contactId`: only those of one contact. */
export async function fetchWaiting(fetcher: Fetch, page: number, contactId?: string): Promise<Waiting | Problem> {
  try {
    const response = await fetcher(`/api/voice/captures?page=${page}${contactId ? `&contact_id=${encodeURIComponent(contactId)}` : ''}`, { cache: 'no-store' });
    if (response.ok) return (await response.json()) as Waiting;
    return response.status === 404 ? 'off' : response.status === 403 ? 'forbidden' : 'failed';
  } catch {
    return 'failed';
  }
}

/** The server lists a field while a person can still act on it, also for a member who may only look. */
const waits = (field: CapturedField) => field.open;

export interface Shown { items: CapturedField[]; total: number; pageSize: number }

/** Decided rows have left the server's list, so the next page is counted from the rows that still wait. */
export const nextPage = ({ items, pageSize }: Shown): number => Math.floor(items.filter(waits).length / pageSize);

/** Every page up to `last` again: the list may have grown or shrunk since, so a page number alone would skip or repeat rows. */
export async function fetchUpTo(fetcher: Fetch, last: number): Promise<Waiting | Problem> {
  const pages = await Promise.all(Array.from({ length: last + 1 }, (_, page) => fetchWaiting(fetcher, page)));
  const read: Waiting[] = [];
  for (const page of pages) {
    if (typeof page === 'string') return page;
    read.push(page);
  }
  return { ...read[last], items: read.flatMap((page) => page.items) };
}

/**
 * The list after a read. Rows decided here stay, with their Undo. The others become what the server says now, or go when it no
 * longer lists them. New rows come last, where "Show more" was pressed.
 */
export function withRead(shown: Shown | null, read: Waiting): Shown {
  const fresh = new Map(read.items.map((row) => [row.id, row]));
  const items: CapturedField[] = [];
  let total = read.total;
  for (const row of shown?.items ?? []) {
    const now = fresh.get(row.id);
    fresh.delete(row.id);
    if (!waits(row)) {
      items.push(row);
      // Decided after this read had started: the server still counted it.
      if (now) total--;
    } else if (now) items.push(now);
  }
  return { items: [...items, ...fresh.values()], total: Math.max(0, total), pageSize: read.page_size };
}

/** The list after a decision. The total goes down only for a row it still counts: a read in between may have dropped the row already. */
export function withDecision(shown: Shown, field: CapturedField): Shown {
  const before = shown.items.find((row) => row.id === field.id);
  if (!before) return { ...shown, items: [...shown.items, field] };
  return { ...shown, items: shown.items.map((row) => (row.id === field.id ? field : row)), total: Math.max(0, shown.total - (waits(before) && !waits(field) ? 1 : 0)) };
}

export function WaitingCaptures() {
  const { data: channels } = useWorkspaceChannels();
  if (!channels) return null;
  if (!voiceCallsShown(channels)) notFound();
  return <WaitingList />;
}

function WaitingList() {
  const [shown, setShown] = useState<Shown | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);

  const show = useCallback((result: Waiting | Problem) => {
    setBusy(false);
    if (typeof result === 'string') return setProblem(result);
    setProblem(null);
    setShown((before) => withRead(before, result));
  }, []);
  useEffect(() => {
    let live = true;
    void fetchWaiting(authFetch, 0).then((result) => { if (live) show(result); });
    return () => { live = false; };
  }, [show]);

  if (problem === 'off') notFound();
  return <WaitingCapturesView items={shown?.items ?? null} total={shown?.total ?? 0} problem={problem} busy={busy}
    onMore={() => { setBusy(true); void fetchUpTo(authFetch, shown ? nextPage(shown) : 0).then(show); }}
    onChange={(field) => setShown((before) => before && withDecision(before, field))} />;
}

export function WaitingCapturesView({ items, total, problem, busy, onMore, onChange }: {
  items: readonly CapturedField[] | null;
  /** How many still wait, on every page. */
  total: number;
  problem: Problem | null;
  busy: boolean;
  /** The next rows, or the first ones after a failed read. */
  onMore: () => void;
  onChange: (field: CapturedField) => void;
}) {
  const t = useTranslations('Voice.capture');
  const tHome = useTranslations('Voice.home');
  return (
    <div data-support-area="calling-agent.captures" className="mx-auto w-full max-w-3xl space-y-4">
      <div>
        <Link href="/calling-agent" className="text-primary mb-2 inline-flex min-h-11 items-center gap-0.5 text-sm hover:underline sm:min-h-0">
          <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden />{tHome('title')}
        </Link>
        <PageHeader title={tHome('captures.title')} subtitle={t('listHint')} />
      </div>
      {!items ? (
        problem === 'forbidden' ? <EmptyState icon={Lock} title={t('forbidden')} />
          : problem ? <InlineError message={t('failed')} onRetry={onMore} />
            : <p role="status" className="text-muted-foreground text-sm">{t('loading')}</p>
      ) : !items.length ? <EmptyState icon={CircleCheck} title={t('nothing')} body={t('nothingBody')} /> : (
        <>
          <p className="text-muted-foreground text-sm" data-capture-waiting={total}>{t('count', { count: total })}</p>
          <CapturedFieldList fields={items} onChange={onChange} inList />
          {items.filter(waits).length < total && (problem ? <InlineError message={t('failed')} onRetry={onMore} /> : (
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy} onClick={onMore}>{t('more')}</Button>
          ))}
        </>
      )}
    </div>
  );
}
