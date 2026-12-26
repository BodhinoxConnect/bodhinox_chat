'use client';

// ca2-e in the contact panel of a chat: the contact details heard in AI phone calls that wait for a person, closed like Tickets. Only their
// number is asked for at first, which holds no value; the values load when the section is opened, because that is audited.
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { PhoneCall } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { voiceCallsShown } from '@/components/calls/call-history/call-api';
import { PanelIcon } from '@/components/inbox/panel-icon';
import { InlineError } from '@/components/ui/inline-error';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';
import { announceContactRecordsChanged } from '@/lib/inbox/panel-reload';
import type { CapturedField } from '@/lib/voice/captures';
import { CapturedFieldList } from './captured-field-row';
import { fetchWaiting, type Shown, withDecision, withRead } from './waiting-captures';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** How many wait for this contact; null when that is not known, or not for this member. */
export async function fetchWaitingCount(fetcher: Fetch, contactId: string): Promise<number | null> {
  try {
    const response = await fetcher(`/api/voice/captures?contact_id=${encodeURIComponent(contactId)}&count=1`, { cache: 'no-store' });
    return response.ok ? ((await response.json()) as { total: number }).total : null;
  } catch {
    return null;
  }
}

interface Known { waiting: number; shown: Shown | null }

interface Props { contactId: string; refreshToken: number; summaryClassName: string }

/** Give it the contact's id as its key. The list is for agents and up who may view contacts, as its route is. */
export function FromCalls(props: Props) {
  const { data: channels } = useWorkspaceChannels();
  const mayDecide = useCan('send-messages', 'calls');
  const { isOpen } = useAreaAccess();
  return voiceCallsShown(channels) && mayDecide && isOpen('/contacts') ? <Waiting {...props} /> : null;
}

function Waiting({ contactId, refreshToken, summaryClassName }: Props) {
  const [open, setOpen] = useState(false);
  const [known, setKnown] = useState<Known>({ waiting: 0, shown: null });
  const [problem, setProblem] = useState<'off' | 'forbidden' | 'failed' | null>(null);

  useEffect(() => {
    let live = true;
    void fetchWaitingCount(authFetch, contactId).then((waiting) => { if (live && waiting !== null) setKnown((before) => ({ ...before, waiting })); });
    return () => { live = false; };
  }, [contactId, refreshToken]);

  // The first opening, and a later count that no longer fits the rows shown here.
  const wanted = open && !problem && known.shown?.total !== known.waiting;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void fetchWaiting(authFetch, 0, contactId).then((result) => {
      if (!live) return;
      if (typeof result === 'string') return setProblem(result);
      setKnown((before) => {
        const shown = withRead(before.shown, result);
        return { waiting: shown.total, shown };
      });
    });
    return () => { live = false; };
  }, [wanted, contactId]);

  function onChange(field: CapturedField) {
    if (!known.shown) return;
    const before = known.shown.items.find((row) => row.id === field.id);
    setKnown((now) => {
      if (!now.shown) return now;
      const shown = withDecision(now.shown, field);
      return { waiting: shown.total, shown };
    });
    if (before?.state !== field.state) announceContactRecordsChanged(contactId);
  }

  return <FromCallsView {...known} problem={problem} summaryClassName={summaryClassName} onOpen={setOpen} onRetry={() => setProblem(null)} onChange={onChange} />;
}

export function FromCallsView({ waiting, shown, problem, summaryClassName, onOpen, onRetry, onChange }: Known & {
  problem: 'off' | 'forbidden' | 'failed' | null;
  summaryClassName: string;
  onOpen: (open: boolean) => void;
  onRetry: () => void;
  onChange: (field: CapturedField) => void;
}) {
  const t = useTranslations('Voice.fromCalls');
  const tCapture = useTranslations('Voice.capture');
  // Rows decided here stay, with their Undo.
  if ((!waiting && !shown) || problem === 'off' || problem === 'forbidden') return null;
  return (
    <>
      <div aria-hidden className="studio-panel-gap" />
      <details data-panel-section="from-calls" data-support-area="inbox.contact-sidebar.from-calls" onToggle={(event) => onOpen(event.currentTarget.open)}>
        <summary className={summaryClassName}>
          <PanelIcon icon={PhoneCall} tone="green" />
          <h3>{t('title')}</h3>
          {waiting > 0 && (
            <span className="bg-muted text-muted-foreground rounded-full px-1.5 text-[11px] font-semibold tabular-nums" data-from-calls-count={waiting}>
              <span aria-hidden>{waiting}</span><span className="sr-only">{tCapture('count', { count: waiting })}</span>
            </span>
          )}
        </summary>
        <div className="space-y-2 [&_dl]:grid-cols-1">
          {shown && <CapturedFieldList fields={shown.items} onChange={onChange} inList />}
          {problem ? <InlineError className="py-4" message={tCapture('failed')} onRetry={onRetry} />
            : !shown && <p role="status" className="text-muted-foreground text-xs">{tCapture('loading')}</p>}
          {shown && shown.items.filter((field) => field.open).length < shown.total && (
            <Link href="/calling-agent/captures" className="text-primary inline-flex min-h-11 items-center text-xs font-medium hover:underline sm:min-h-0" data-from-calls-all>{t('all')}</Link>
          )}
        </div>
      </details>
    </>
  );
}
