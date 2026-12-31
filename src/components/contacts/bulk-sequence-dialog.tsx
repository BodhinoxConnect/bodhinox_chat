'use client';

/**
 * Many contacts into one sequence (A07, 172). It sends to customers, so the window first shows how many will join and how many are left
 * out and why; the server counts both. The server lets nobody into the same sequence twice, so trying again after a lost answer is safe.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest, type ApiFailure } from '@/components/appointments/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import type { BulkScope } from '@/lib/contacts/bulk';
import { MAX_BULK_SEQUENCE } from '@/lib/contacts/tools-flag';
import type { SequenceSummary } from '@/lib/sequences/store';
import type { SequenceLeftOut } from '@/lib/sequences/subscriptions';

/** The contacts as they were when the window opened, and how many the page showed. */
export interface BulkSequenceRequest { scope: BulkScope; count: number }
interface Counted { changed: number; left_out: SequenceLeftOut }
interface Props {
  onClose: () => void;
  /** They joined: the selection is done with. */
  onDone: () => void;
  /** Other contacts match now than the page showed. */
  onStale: () => void;
}

export function BulkSequenceDialog({ request, focusAfter, ...props }: Props & {
  request: BulkSequenceRequest | null;
  /** Where the keyboard goes on once the bar with the button that opened the window is gone. */
  focusAfter: RefObject<HTMLElement | null>;
}) {
  const [busy, setBusy] = useState(false);
  const gone = useRef(false);
  useEffect(() => { if (request) gone.current = false; }, [request]);
  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open && !busy) props.onClose(); }}>
      <DialogContent data-support-area="contacts.bulk-actions.sequence" className="sm:max-w-md" finalFocus={() => (gone.current && focusAfter.current) || true}>
        {request && <Body request={request} busy={busy} setBusy={setBusy} onClose={props.onClose}
          onDone={() => { gone.current = true; props.onDone(); }} onStale={() => { gone.current = true; props.onStale(); }} />}
      </DialogContent>
    </Dialog>
  );
}

function Body({ request, busy, setBusy, onClose, onDone, onStale }: Props & { request: BulkSequenceRequest; busy: boolean; setBusy: (busy: boolean) => void }) {
  const t = useTranslations('Contacts.bulkSequence');
  const tPage = useTranslations('Contacts.page');
  const tList = useTranslations('Contacts.redesign');
  const tKinds = useTranslations('AutomationList.kinds');
  const tTags = useTranslations('Settings.tagsAndFields.manage');
  const tUi = useTranslations('UiPrimitives');
  const tooMany = request.count > MAX_BULK_SEQUENCE;
  const [sequences, setSequences] = useState<SequenceSummary[] | null>(null);
  const [unread, setUnread] = useState(false);
  const [picked, setPicked] = useState('');
  const [counted, setCounted] = useState<Counted | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** Goes up to read or count again. */
  const [again, setAgain] = useState(0);

  useEffect(() => {
    if (tooMany) return;
    let live = true;
    void apiRequest<{ sequences: SequenceSummary[] }>('/api/sequences').then((r) => {
      if (!live) return;
      setUnread(!r.ok);
      if (r.ok) setSequences(r.data.sequences.filter((one) => one.status !== 'archived'));
    });
    return () => { live = false; };
  }, [tooMany, again]);

  const send = useCallback((sequenceId: string, preview: boolean) => apiRequest<Counted>('/api/contacts/bulk', {
    method: 'POST',
    body: { scope: request.scope, action: { type: 'add_to_sequence', sequenceId, ...(preview ? { preview: true } : {}) }, expected: request.count },
  }), [request]);

  /** What a refused count or press means. */
  function refused(r: ApiFailure, otherwise: string) {
    if (r.status === 409) {
      toast.error(tPage('bulkCountChanged'));
      onStale();
    } else if (r.status === 404) {
      setPicked('');
      setProblem(t('gone'));
      setAgain((n) => n + 1);
    } else setProblem(r.status === 429 ? tTags('tooFast') : otherwise);
  }

  useEffect(() => {
    if (!picked) return;
    let live = true;
    void send(picked, true).then((r) => {
      if (!live) return;
      if (r.ok) setCounted(r.data);
      else refused(r, tUi('loadFailed'));
    });
    return () => { live = false; };
    // Once for each choice: `refused` is a new function whenever the page behind the window draws.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, again, send]);

  async function add() {
    if (busy || !counted?.changed) return;
    setProblem(null);
    setBusy(true);
    const r = await send(picked, false);
    setBusy(false);
    if (!r.ok) {
      refused(r, t('failed'));
      // No answer, or the server broke off: a new count says who is in it already.
      if (r.status === 0 || r.status >= 500) {
        setCounted(null);
        setAgain((n) => n + 1);
      }
      return;
    }
    toast.success(t('added', { count: r.data.changed, name: sequences?.find((one) => one.id === picked)?.name ?? '' }));
    onDone();
  }

  const sequence = sequences?.find((one) => one.id === picked);
  const reasons = Object.entries(counted?.left_out ?? {}).filter(([, count]) => count > 0) as [keyof SequenceLeftOut, number][];
  const leftOut = reasons.reduce((sum, [, count]) => sum + count, 0);

  return (
    <>
      <DialogHeader className="pe-8">
        <DialogTitle>{t('action')}</DialogTitle>
        <DialogDescription>{tList('countLabel', { count: request.count })}. {t('body')}</DialogDescription>
      </DialogHeader>
      {tooMany ? <InlineError className="py-3" message={t('tooMany', { max: MAX_BULK_SEQUENCE })} />
        : unread ? <InlineError className="py-3" message={tUi('loadFailed')} onRetry={() => setAgain((n) => n + 1)} />
        : sequences?.length === 0 ? <p className="text-[13px] text-muted-foreground">{t('empty')}</p> : (
          <div className="space-y-1.5">
            <Label htmlFor="bulk-sequence">{tKinds('sequence')}</Label>
            <OptionSelect id="bulk-sequence" value={picked} disabled={busy || sequences === null} placeholder={sequences ? t('choose') : tUi('loading')}
              onValueChange={(id) => { setCounted(null); setProblem(null); setPicked(id); }}
              options={(sequences ?? []).map((one) => ({ value: one.id, label: `${one.name} (${one.channel === 'instagram' ? 'Instagram' : 'WhatsApp'})` }))} />
          </div>
        )}
      <div role="status" data-sequence-count className="space-y-2 text-[13px] empty:hidden">
        {counted ? (
          <>
            <p className="text-[15px] font-semibold text-foreground">{t('willJoin', { count: counted.changed })}</p>
            {leftOut > 0 && (
              <div className="rounded-xl bg-muted px-3 py-2">
                <p className="text-foreground">{t('leftOut', { count: leftOut })}</p>
                <ul className="text-muted-foreground">
                  {reasons.map(([reason, count]) => (
                    <li key={reason} data-left-out={reason} className="flex justify-between gap-3">
                      <span>{t(`reasons.${reason}`)}</span>
                      <span className="tabular-nums">{count}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {counted.changed > 0 && sequence && sequence.status !== 'active' && <p className="text-amber-700 dark:text-amber-400">{t('notRunning')}</p>}
          </>
        ) : picked && !problem ? <p className="text-muted-foreground">{t('counting')}</p> : null}
      </div>
      {/* Without a count the same request can be made again; after a press, the button itself does that. */}
      {problem && <InlineError className="py-3" message={problem} onRetry={picked && !counted ? () => { setProblem(null); setAgain((n) => n + 1); } : undefined} />}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>{tPage('cancel')}</Button>
        <Button disabled={busy || !counted?.changed} focusableWhenDisabled className="aria-disabled:opacity-50" onClick={() => void add()}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          {t('add', { count: counted?.changed ?? 0 })}
        </Button>
      </DialogFooter>
    </>
  );
}
