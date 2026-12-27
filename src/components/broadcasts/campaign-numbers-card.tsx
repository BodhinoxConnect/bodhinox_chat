'use client';

// The campaign page's numbers (backlog 74): who is sent to from which, and "Send the remaining people of this number from ...".
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowRightLeft, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { OptionSelect } from '@/components/ui/option-select';
import { fetchCampaignNumbers, moveCampaignNumber } from '@/lib/broadcasts/campaign-client';
import type { CampaignNumber, CampaignNumbersView } from '@/lib/broadcasts/number-choice';
import type { Broadcast } from '@/types';

/** Refusals of the move with a text of their own. */
const REFUSALS = ['campaign_busy', 'whatsapp_number_unavailable', 'products_unavailable', 'conflict'] as const;

/**
 * Whether the people of `n` can be moved now. While the campaign sends, only those of a number that cannot go on by itself; one that
 * waits, is held or stopped part-way is not sending (`active`). The server refuses during a pass anyway.
 */
export const canMove = (n: CampaignNumber, view: CampaignNumbersView, campaign: Pick<Broadcast, 'status' | 'pause_reason'>) =>
  n.waiting > 0 && campaign.pause_reason !== 'template_changed' && campaign.pause_reason !== 'offer_ended' && view.targets.some((x) => x !== n.id)
  && (campaign.status !== 'sending' || !view.active || !n.works);

export function CampaignNumbersCard({ campaign, onMoved }: {
  campaign: Broadcast;
  /** `goOn`: the campaign can be resumed now. */
  onMoved: (goOn: boolean) => Promise<void> | void;
}) {
  const t = useTranslations('Campaigns.numbers');
  const tn = useTranslations('whatsappNumbers');
  const { numbers } = useWhatsAppNumbers();
  const [view, setView] = useState<CampaignNumbersView | null>(null);
  const [from, setFrom] = useState<CampaignNumber | null>(null);
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const { id, status, waiting_until: until, pause_reason: reason } = campaign;
  const progress = campaign.number_mode ? campaign.sent_count + campaign.failed_count : 0;
  const load = useCallback(() => fetchCampaignNumbers(id).then(setView), [id]);
  useEffect(() => { void load(); }, [load, status, until, progress]);
  // One that sends now may stop part-way, which changes nothing else on the page.
  const active = view?.active;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => { void load(); }, 60_000);
    return () => clearInterval(timer);
  }, [active, load]);
  if (!view) return null;

  const movable = (n: CampaignNumber) => canMove(n, view, campaign);
  if (!view.mode && !view.numbers.some(movable)) return null;
  const label = (number: string) => {
    const found = numbers.find((n) => n.id === number);
    return found ? numberLabel(found, tn) : '—';
  };
  const goOn = status !== 'scheduled' && reason !== 'awaiting_template';

  async function move() {
    if (!from || !to) return;
    setBusy(true);
    try {
      const { moved, review } = await moveCampaignNumber(id, from.id, to);
      setFrom(null);
      toast.success([t('moved', { count: moved }), ...(review ? [t('review', { count: review })] : [])].join(' '));
      await load();
      await onMoved(goOn);
    } catch (error) {
      const code = REFUSALS.find((c) => c === (error as { code?: string }).code);
      toast.error(t(`refused.${code ?? 'other'}`));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label={t('cardTitle')} data-testid="campaign-numbers-card" className="rounded-group border border-separator bg-grouped-surface text-sm">
      <h2 className="px-4 pt-4 font-medium text-foreground">{t('cardTitle')}</h2>
      <ul className="divide-y divide-separator">
        {view.numbers.map((n) => (
          <li key={n.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1 basis-48">
              <p id={`campaign-number-${n.id}`} className="text-foreground [overflow-wrap:anywhere]">{label(n.id)}</p>
              <p className="text-muted-foreground">{t('people', { count: n.people })}{n.waiting > 0 && ` · ${t('waiting', { count: n.waiting })}`}</p>
              {!n.works && <p className="text-destructive">{t('notWorking')}</p>}
            </div>
            {movable(n) && (
              <Button size="sm" variant="outline" aria-describedby={`campaign-number-${n.id}`} className="h-auto min-h-8 max-w-full shrink whitespace-normal py-1.5 text-left" onClick={() => { setTo(''); setFrom(n); }}>
                <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden />
                {t('move')}
              </Button>
            )}
          </li>
        ))}
        {view.others && (
          <li className="px-4 py-3">
            <p className="text-foreground">{t('otherNumbers')}</p>
            <p className="text-muted-foreground">{t('people', { count: view.others.people })}{view.others.waiting > 0 && ` · ${t('waiting', { count: view.others.waiting })}`}</p>
          </li>
        )}
      </ul>
      <Dialog open={from !== null} onOpenChange={(open) => { if (!open && !busy) setFrom(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('dialogTitle', { number: from ? label(from.id) : '' })}</DialogTitle>
            <DialogDescription>{t('dialogBody', { count: from?.waiting ?? 0 })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <label htmlFor="campaign-move-to" className="sr-only">{t('chooseNumber')}</label>
            <OptionSelect id="campaign-move-to" className="h-11" value={to} onValueChange={setTo}
              options={[{ value: '', label: t('chooseNumber') }, ...view.targets.filter((n) => n !== from?.id).map((n) => ({ value: n, label: label(n) }))]} />
            {reason === 'spam_limit' && (
              <p className="rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-amber-700 dark:text-amber-400">{t('spamWarning')}</p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFrom(null)} disabled={busy}>{t('cancel')}</Button>
            <Button onClick={move} disabled={busy || !to}>
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
              {t(goOn ? 'confirmGoOn' : 'confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
