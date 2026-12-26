'use client';

// Who paid after this campaign and who did not (backlog 347): the four counts of GET /api/broadcasts/[id]/payment-groups,
// each opening its people with "Create segment". The rule is in src/lib/broadcasts/payment-groups.ts, so the list and
// the segment always match the number. Nothing at all while the server answers 404 (switched off).

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, WalletCards } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { PAYMENT_GROUPS, type PaymentGroup } from '@/lib/audience/outcomes';
import {
  createResultSegment, fetchPaymentGroupContacts, fetchPaymentGroups, type PaymentGroupContact, type PaymentGroupCounts,
} from '@/lib/broadcasts/campaign-client';

type Campaign = { id: string; name: string };

export function CampaignPaymentsCard({ campaign, refreshKey }: {
  campaign: Campaign;
  /** Changes when the campaign's status or sent count does: the counts are read again. */
  refreshKey: string;
}) {
  const [groups, setGroups] = useState<PaymentGroupCounts | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState<PaymentGroup | null>(null);

  useEffect(() => {
    let live = true;
    fetchPaymentGroups(campaign.id).then(
      (next) => { if (live) { setGroups(next); setFailed(false); } },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [campaign.id, refreshKey, attempt]);

  if (!groups && !failed) return null;
  return (
    <>
      <CampaignPaymentsView groups={groups} onShow={setShown} onRetry={() => setAttempt((n) => n + 1)} />
      {/* Mounted only while open, so each opening reads the list again. */}
      {shown && <PaymentGroupDialog key={shown} campaign={campaign} group={shown} onClose={() => setShown(null)} />}
    </>
  );
}

/** The card itself; without counts it says that they could not be loaded. */
export function CampaignPaymentsView({ groups, onShow, onRetry }: {
  groups: PaymentGroupCounts | null;
  onShow: (group: PaymentGroup) => void;
  onRetry: () => void;
}) {
  const t = useTranslations('Broadcasts.detail.payments');
  const locale = useLocale();
  const cell = 'flex min-w-0 flex-col justify-between gap-1 bg-grouped-surface px-4 py-3 text-start';
  return (
    <section data-support-area="campaigns.broadcast-detail.payments" data-testid="campaign-payments" aria-label={t('title')}
      className="overflow-hidden rounded-group border border-separator bg-grouped-surface text-sm">
      <h2 className="flex items-center gap-2 p-4 pb-3 font-medium text-foreground">
        <WalletCards className="h-4 w-4 shrink-0 text-primary" aria-hidden />
        {t('title')}
      </h2>
      {groups ? (
        <div className="grid grid-cols-2 gap-px border-y border-separator bg-separator sm:grid-cols-4">
          {PAYMENT_GROUPS.map((group) => {
            const count = groups[group].toLocaleString(locale);
            const text = (
              <>
                <span className="text-[13px] font-medium break-words text-muted-foreground">{t(`groups.${group}`)}</span>
                <b className={groups[group] ? 'text-xl font-semibold tabular-nums text-primary' : 'text-xl font-semibold tabular-nums text-foreground'}>{count}</b>
              </>
            );
            // Nobody in the group: a number, not a button that opens an empty list.
            return groups[group] ? (
              <button key={group} type="button" aria-haspopup="dialog" aria-label={t('showList', { group: t(`groups.${group}`), count })}
                onClick={() => onShow(group)}
                className={`${cell} outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset`}>
                {text}
              </button>
            ) : <div key={group} className={cell}>{text}</div>;
          })}
        </div>
      ) : <InlineError onRetry={onRetry} className="py-6" />}
      <div className="space-y-1 p-4 pt-3 text-xs text-muted-foreground">
        <p>{t('hint')}</p>
        <p>{t('note')}</p>
      </div>
    </section>
  );
}

function PaymentGroupDialog({ campaign, group, onClose }: { campaign: Campaign; group: PaymentGroup; onClose: () => void }) {
  const router = useRouter();
  const t = useTranslations('Broadcasts.detail.payments');
  const ta = useTranslations('Campaigns.actions');
  const tc = useTranslations('Campaigns.sendControls');
  const ts = useTranslations('Contacts.segments.rfm');
  const [saving, setSaving] = useState(false);

  async function makeSegment() {
    setSaving(true);
    try {
      const segment = await createResultSegment(campaign.id, group);
      onClose();
      toast.success(tc('toastSegmentCreated', { name: segment.name }), {
        action: { label: ta('open'), onClick: () => router.push(`/contacts?segment=${encodeURIComponent(segment.id)}`) },
      });
    } catch (error) {
      toast.error(ta('actionFailed', { error: error instanceof Error ? error.message : '' }));
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent data-support-area="campaigns.broadcast-detail.payments" className="flex max-h-[85vh] flex-col sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(`groups.${group}`)}</DialogTitle>
          <DialogDescription className="break-words">
            {campaign.name}
            <span className="mt-1 block text-xs">{t(`about.${group}`)}</span>
          </DialogDescription>
        </DialogHeader>
        <div className="slim-scroll -mx-4 min-h-0 flex-1 overflow-y-auto border-t border-separator px-4">
          <PaymentGroupPeople id={campaign.id} group={group} />
        </div>
        <DialogFooter>
          {/* Not where the keyboard starts: a second Enter would make a segment. */}
          <Button data-skip-first-focus="" disabled={saving} onClick={() => void makeSegment()}>
            {saving && <Loader2 className="animate-spin" aria-hidden />}
            {ts('createSegment')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PaymentGroupPeople({ id, group }: { id: string; group: PaymentGroup }) {
  const t = useTranslations('Broadcasts.detail');
  const tp = useTranslations('Broadcasts.detail.payments');
  const tu = useTranslations('UiPrimitives');
  const [people, setPeople] = useState<PaymentGroupContact[] | null>(null);
  // Where the next page starts; null when there is none.
  const [next, setNext] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (offset: number, live: () => boolean = () => true) => {
    setBusy(true);
    setFailed(false);
    try {
      const page = await fetchPaymentGroupContacts(id, group, offset);
      if (!live()) return;
      // Somebody who paid between two pages shifts the list: nobody shows twice.
      setPeople((now) => {
        const kept = offset && now ? now : [];
        const seen = new Set(kept.map((person) => person.id));
        return [...kept, ...page.contacts.filter((person) => !seen.has(person.id))];
      });
      const end = offset + page.contacts.length;
      setNext(page.contacts.length && end < page.total ? end : null);
    } catch {
      if (live()) setFailed(true);
    } finally {
      if (live()) setBusy(false);
    }
  }, [id, group]);

  useEffect(() => {
    let live = true;
    void load(0, () => live);
    return () => { live = false; };
  }, [load]);

  if (failed && !people) return <InlineError onRetry={() => void load(0)} />;
  if (!people) return (
    <div role="status" aria-label={tu('loading')} className="flex justify-center py-10">
      <Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden />
    </div>
  );
  if (!people.length) return <p className="py-8 text-center text-sm text-muted-foreground">{tp('empty')}</p>;
  return (
    <>
      <ul data-support-redact="" className="divide-y divide-separator">
        {people.map((person) => (
          <li key={person.id} className="py-2.5">
            <span className="block truncate font-medium text-foreground">{person.name || t('unknownContact')}</span>
            {person.phone && <span className="block text-xs tabular-nums text-muted-foreground" dir="ltr">{person.phone}</span>}
          </li>
        ))}
      </ul>
      {failed && <p role="alert" className="pb-2 text-center text-sm text-red-600 dark:text-red-400">{tu('loadFailed')}</p>}
      {next !== null && (
        <div className="flex justify-center pb-3">
          <Button variant="outline" disabled={busy} onClick={() => void load(next)}>
            {busy && <Loader2 className="animate-spin" aria-hidden />}
            {t('sales.loadMore')}
          </Button>
        </div>
      )}
    </>
  );
}
