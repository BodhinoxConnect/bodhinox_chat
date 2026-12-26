'use client';

// Voice health › Price: what a minute of a phone call costs, all prices, and a new one (GET and POST
// /api/platform/voice/price; permission 'billing'). A price is only ever added: one that has not started is
// replaced by a new one for the same day. Says it plainly when the switch is on but calls are not charged.
// ca3-b: the same for the monthly rent of a phone number (tab Lines; /api/platform/voice/lines/number-price), which asks once more before it is
// saved, because it counts for every line of every workspace.

import { useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DatePicker } from '@/components/ui/date-picker';
import { Label } from '@/components/ui/label';
import type { PlatformVoicePrices } from '@/types/platform';
import { indiaDay, indiaMidnight, toMinor } from '../../_components/console-model';
import { CardSkeleton, ConsoleDate, ConsoleError, ConsoleSection, ConsoleTable, StatusMessage, StatusPill, Td, Th, Tr } from '../../_components/console-ui';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { RupeesField, useRupees, VOICE_REASON_MIN, VoiceReasonField } from '../../_components/voice-money';

const ERRORS = ['invalid', 'reason_required', 'invalid_voice_price', 'voice_price_in_past', 'rate_limited'] as const;
const DAY_MS = 86_400_000;

/** price: a minute of a call. numberPrice: a phone number for a month. Each names its texts. */
type PriceItem = 'price' | 'numberPrice';
const PATHS: Record<PriceItem, string> = { price: '/api/platform/voice/price', numberPrice: '/api/platform/voice/lines/number-price' };
const IDS: Record<PriceItem, string> = { price: 'voice-price', numberPrice: 'voice-number-price' };

export function PriceSection({ item = 'price' }: { item?: PriceItem }) {
  const t = useTranslations(`Platform.voice.${item}`);
  const { data, error, retry, refresh } = usePlatformData<PlatformVoicePrices>(PATHS[item]);
  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />;
  if (!data) return <CardSkeleton count={1} lines={4} />;
  // After a try that failed too: its answer may only have been lost, and then the list has the price. The form stays as it was typed.
  return <PriceView item={item} data={data} onTried={(saved) => void refresh().catch(saved ? retry : () => {})} />;
}

export function PriceView({ item = 'price', data, onTried }: { item?: PriceItem; data: PlatformVoicePrices; onTried: (saved: boolean) => void }) {
  const t = useTranslations(`Platform.voice.${item}`);
  const id = IDS[item];
  const rupees = useRupees();
  const { walletOn, prices } = data;
  const [now] = useState(() => Date.now());
  const current = prices.find((p) => p.current);
  const state = (index: number) => {
    const price = prices[index];
    if (price.current) return 'current';
    // Two prices for the same start: the newest one counts, and it comes first.
    return Date.parse(price.validFrom) > now && prices.findIndex((p) => p.validFrom === price.validFrom) === index ? 'later' : 'earlier';
  };
  return (
    <ConsoleSection title={t('title')} description={t('help')} testId={id} bodyClassName="flex flex-col gap-5">
      {current && <p className="text-title-3 text-foreground" data-testid={`${id}-current`}>{t('current', { price: rupees(current.paise) })}</p>}
      {(!walletOn || !current) && (
        <p data-testid={`${id}-not-charged`} className="text-callout flex gap-2.5 rounded-control border border-amber-500/30 bg-amber-500/8 px-3 py-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          {t(walletOn ? 'noPrice' : 'switchOff')}
        </p>
      )}
      {prices.length > 0 && (
        <ConsoleTable label={t('history')} testId={`${id}-table`}>
          <thead><tr><Th>{t('columns.price')}</Th><Th>{t('columns.from')}</Th><Th>{t('columns.state')}</Th><Th>{t('columns.by')}</Th></tr></thead>
          <tbody>
            {prices.map((price, index) => (
              <Tr key={price.id}>
                <Td className="tabular-nums">{rupees(price.paise)}</Td>
                <Td className="whitespace-nowrap"><ConsoleDate value={price.validFrom} time /></Td>
                <Td><StatusPill tone={state(index) === 'current' ? 'green' : state(index) === 'later' ? 'blue' : 'neutral'}>{t(`states.${state(index)}`)}</StatusPill></Td>
                <Td className="text-muted-foreground">{price.createdByEmail}</Td>
              </Tr>
            ))}
          </tbody>
        </ConsoleTable>
      )}
      <PriceForm item={item} onTried={onTried} />
    </ConsoleSection>
  );
}

export function PriceForm({ item, onTried }: { item: PriceItem; onTried: (saved: boolean) => void }) {
  const t = useTranslations(`Platform.voice.${item}`);
  const id = IDS[item];
  const errorText = useErrorText();
  const rupees = useRupees();
  // What was asked about, kept while the window closes and the form is already empty.
  const [asking, setAsking] = useState<{ paise: number; day: string } | null>(null);
  // Two clicks before the page is drawn again would add the price twice.
  const sending = useRef(false);
  const [amount, setAmount] = useState('');
  const [day, setDay] = useState('');
  const [tomorrow] = useState(() => indiaDay(Date.now() + DAY_MS));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paise = toMinor(amount);

  async function save() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setSaved(false);
    setError(null);
    try {
      await platformApi(PATHS[item], { body: { paise, validFrom: day ? indiaMidnight(day) : null, reason: reason.trim() } });
      setAmount('');
      setDay('');
      setReason('');
      setSaved(true);
      onTried(true);
    } catch (e) {
      setError(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
      onTried(false);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => { event.preventDefault(); if (item === 'numberPrice') setAsking({ paise: paise ?? 0, day }); else void save(); }} className="border-border flex flex-col gap-4 border-t pt-4" aria-label={t('add')}>
      <h3 className="text-callout text-foreground font-semibold">{t('add')}</h3>
      <div className="grid gap-4 sm:grid-cols-2">
        <RupeesField id={`${id}-amount`} label={t('amount')} value={amount} onChange={setAmount} />
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor={`${id}-start`}>{t('startsOn')}</Label>
          <DatePicker id={`${id}-start`} label={t('startsOn')} placeholder={t('startsNow')} value={day} onChange={setDay} min={tomorrow} variant="field" aria-describedby={`${id}-start-hint`} />
          <p id={`${id}-start-hint`} className="text-footnote text-muted-foreground">{t('startsHint')}</p>
          {day && <Button type="button" size="sm" variant="secondary" className="w-fit" onClick={() => setDay('')}>{t('clearStart')}</Button>}
        </div>
      </div>
      <VoiceReasonField id={`${id}-reason`} value={reason} onChange={setReason} />
      <p className="text-footnote text-muted-foreground">{t('replaceHelp')}</p>
      {error ? <StatusMessage tone="error">{error}</StatusMessage> : saved ? <StatusMessage>{t('saved')}</StatusMessage> : null}
      <Button type="submit" className="w-fit" disabled={busy || paise === null || reason.trim().length < VOICE_REASON_MIN}>{t('save')}</Button>
      {item === 'numberPrice' && (
        <ConfirmDialog open={!!asking} onOpenChange={(open) => { if (!open) setAsking(null); }} destructive title={t('confirm.title', { price: rupees(asking?.paise ?? 0) })}
          body={<>{asking?.day ? <>{t('confirm.from')} <ConsoleDate value={indiaMidnight(asking.day)} time />. </> : <>{t('confirm.now')} </>}{t('confirm.body')}</>}
          confirmLabel={t('save')} onConfirm={save} />
      )}
    </form>
  );
}
