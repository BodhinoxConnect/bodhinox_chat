'use client';

// ca2-a one contact field heard in an AI call: the value, the contact's value now, the caller's words as proof, and the buttons to
// approve, reject or undo. Used on the call page and in the waiting list. A caller controls the value and the quote: plain text only.
import { useId, useRef, useState } from 'react';
import Link from 'next/link';
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { stripBidi } from '@/lib/ui/bidi';
import type { CallCapture, CapturedField } from '@/lib/voice/captures';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type CaptureAction = 'approve' | 'reject' | 'undo';
export type CaptureProblem = 'changed' | 'undoChanged' | 'decided' | 'noContact' | 'fieldGone' | 'gone' | 'failed';

/** A 409 code of the server as the sentence to show. */
const refusal = (code: unknown, action: CaptureAction): CaptureProblem =>
  code === 'value_changed' ? (action === 'undo' ? 'undoChanged' : 'changed')
    : code === 'already_decided' || code === 'not_undoable' ? 'decided'
      : code === 'no_contact' ? 'noContact' : code === 'field_gone' ? 'fieldGone' : 'failed';

/**
 * Sends one decision. An approval carries the contact's value as this screen shows it; when that is no longer true the server
 * refuses, and the field is read again so that the person decides on the new value. Nothing is ever approved twice by itself.
 */
export async function decide(fetcher: Fetch, field: CapturedField, action: CaptureAction): Promise<{ field: CapturedField; problem: CaptureProblem | null }> {
  try {
    const response = await fetcher(`/api/voice/captures/${field.id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action === 'approve' ? { action, seen_value: field.current_value } : { action }),
    });
    const body = await response.json().catch(() => null) as { field?: CapturedField; code?: string } | null;
    if (response.ok && body?.field) return { field: body.field, problem: null };
    if (response.status !== 409 && response.status !== 404) return { field, problem: 'failed' };
    const again = await fetcher(`/api/voice/calls/${field.call_id}/capture`, { cache: 'no-store' });
    if (!again.ok && again.status !== 404) return { field, problem: 'failed' };
    const found = again.ok ? ((await again.json()) as CallCapture).fields?.find((row) => row.id === field.id) : undefined;
    return found ? { field: found, problem: refusal(body?.code, action) } : { field: { ...field, open: false, can_approve: false, can_undo: false }, problem: 'gone' };
  } catch {
    return { field, problem: 'failed' };
  }
}

/** The name of a field: a custom one brings its own, a built-in one is named here. */
export function useFieldName(): (field: { field: string; label: string | null }) => string {
  const t = useTranslations('Voice.capture');
  return ({ field, label }) => label ?? (field === 'name' || field === 'email' || field === 'company' || field === 'city' ? t(`fields.${field}`) : t('deletedField'));
}

export function CapturedFieldRow({ field, onChange, inList = false }: {
  field: CapturedField;
  onChange: (field: CapturedField) => void;
  /** In the waiting list: also names the contact and links to the call. */
  inList?: boolean;
}) {
  const t = useTranslations('Voice.capture');
  const tCalls = useTranslations('Voice.calls');
  const nameOf = useFieldName();
  const { formatDate } = useWorkspaceTime();
  const row = useRef<HTMLLIElement>(null);
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<CaptureProblem | null>(null);
  // The value goes to the contact, whatever area the screen belongs to.
  const mayDecide = useCan('send-messages', 'contacts');
  const { isOpen } = useAreaAccess();
  const contactHref = `/contacts/${field.contact?.id}`;
  const waiting = field.state === 'proposed';
  const current = field.current_value?.trim() ? field.current_value : null;
  const old = field.old_value?.trim() ? field.old_value : null;
  const replaces = field.can_approve && current !== null && current !== field.value;

  async function act(action: CaptureAction, pressed: HTMLElement) {
    setBusy(true);
    setProblem(null);
    const result = await decide(authFetch, field, action);
    setBusy(false);
    setProblem(result.problem);
    onChange(result.field);
    if (!result.problem) toast.success(t(`done.${action}`));
    // The pressed button may be gone now: keep the keyboard at this row, unless the person is on another control.
    const active = document.activeElement;
    if (!active || active === document.body || active === pressed) row.current?.focus({ preventScroll: true });
  }
  const button = (action: CaptureAction) => (
    <Button type="button" size="sm" variant={action === 'approve' ? 'default' : 'outline'} className="min-h-11 sm:min-h-8" disabled={busy}
      aria-describedby={`${id}-name${action === 'approve' && replaces ? ` ${id}-replaces` : ''}`} onClick={(event) => void act(action, event.currentTarget)} data-capture-action={action}>
      {t(action)}
    </Button>
  );

  return (
    <li ref={row} tabIndex={-1} aria-labelledby={`${id}-name`} data-captured-field={field.id} data-capture-state={field.state}
      className="focus-visible:outline-primary space-y-3 p-4 focus-visible:outline-2 focus-visible:-outline-offset-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 id={`${id}-name`} className="min-w-0 text-sm font-medium break-words"><Bdi>{nameOf(field)}</Bdi></h3>
        <Badge variant={waiting ? 'outline' : 'secondary'}>{t(`states.${field.state}`)}</Badge>
        {field.decided_at && (
          <span className="text-muted-foreground min-w-0 text-xs break-words">
            {field.state !== 'written' && <><Bdi>{field.decided_by?.name ?? tCalls('formerMember')}</Bdi> · </>}{formatDate(field.decided_at, 'datetime')}
          </span>
        )}
      </div>
      {inList && (
        <p className="flex flex-wrap items-center gap-x-2 text-sm">
          {field.contact && (isOpen(contactHref) ? (
            <Link href={contactHref} className="text-primary inline-flex min-h-11 min-w-0 items-center break-words hover:underline sm:min-h-0">
              <Bdi>{field.contact.name ?? t('unnamed')}</Bdi>
            </Link>
          ) : <span className="min-w-0 break-words"><Bdi>{field.contact.name ?? t('unnamed')}</Bdi></span>)}
          <Link href={`/inbox/calls/ai/${field.call_id}`} className="text-primary inline-flex min-h-11 items-center hover:underline sm:min-h-0" data-capture-call>{tCalls('openCall')}</Link>
          <span className="text-muted-foreground text-xs">{formatDate(field.created_at, 'datetime')}</span>
        </p>
      )}
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-muted-foreground text-xs">{t('heard')}</dt>
          <dd className="font-medium break-words" data-capture-value><Bdi>{field.value}</Bdi></dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground text-xs">{t('current')}</dt>
          <dd className="break-words" data-capture-current>{current ? <Bdi>{current}</Bdi> : <span className="text-muted-foreground">{t('empty')}</span>}</dd>
        </div>
        {field.can_undo && (
          <div className="min-w-0">
            <dt className="text-muted-foreground text-xs">{t('before')}</dt>
            <dd className="break-words">{old ? <Bdi>{old}</Bdi> : <span className="text-muted-foreground">{t('empty')}</span>}</dd>
          </div>
        )}
      </dl>
      <figure className="min-w-0 text-sm">
        <figcaption className="text-muted-foreground text-xs">{t('quote')}</figcaption>
        <blockquote dir="auto" className="customer-text border-border mt-1 border-s-2 ps-3 break-words whitespace-pre-wrap" data-capture-quote>{field.quote}</blockquote>
      </figure>
      {waiting && !field.contact && <p className="text-muted-foreground text-sm">{t('noContact')}</p>}
      {field.can_approve && (field.reason === 'low_confidence' || field.reason === 'not_read_back') && (
        <p className="text-muted-foreground text-sm">{t(`reasons.${field.reason}`)}</p>
      )}
      {replaces && (
        <p id={`${id}-replaces`} className="flex items-start gap-2 text-sm" data-capture-replaces>
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden />
          <span className="min-w-0 break-words">{t.rich('replaces', { value: stripBidi(current), b: (chunks) => <bdi className="font-medium">{chunks}</bdi> })}</span>
        </p>
      )}
      {problem && <p role="alert" className="text-destructive text-sm" data-capture-problem={problem}>{t(`problems.${problem}`)}</p>}
      {mayDecide && (waiting && problem !== 'gone' || field.can_undo) && (
        <div className="flex flex-wrap gap-2">
          {field.can_approve && button('approve')}
          {waiting && button('reject')}
          {field.can_undo && button('undo')}
        </div>
      )}
    </li>
  );
}

export function CapturedFieldList({ fields, onChange, inList }: { fields: readonly CapturedField[]; onChange: (field: CapturedField) => void; inList?: boolean }) {
  return (
    <ul className="border-border/60 bg-card divide-border/60 divide-y overflow-hidden rounded-2xl border" data-captured-fields>
      {fields.map((field) => <CapturedFieldRow key={field.id} field={field} onChange={onChange} inList={inList} />)}
    </ul>
  );
}
