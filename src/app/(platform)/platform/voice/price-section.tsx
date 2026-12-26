'use client';

// Voice health › Price: what a minute of a phone call costs, all prices, and a new one (GET and POST
// /api/platform/voice/price; permission 'billing'). A price is only ever added: one that has not started is
// replaced by a new one for the same day. Says it plainly when the switch is on but calls are not charged.

import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { Label } from '@/components/ui/label';
import type { PlatformVoicePrices } from '@/types/platform';
import { indiaDay, indiaMidnight, toMinor } from '../../_components/console-model';
import { CardSkeleton, ConsoleDate, ConsoleError, ConsoleSection, ConsoleTable, StatusMessage, StatusPill, Td, Th, Tr } from '../../_components/console-ui';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { RupeesField, useRupees, VOICE_REASON_MIN, VoiceReasonField } from '../../_components/voice-money';

const ERRORS = ['invalid', 'reason_required', 'invalid_voice_price', 'voice_price_in_past', 'rate_limited'] as const;
const DAY_MS = 86_400_000;

export function PriceSection() {
  const t = useTranslations('Platform.voice.price');
  const { data, error, retry, refresh } = usePlatformData<PlatformVoicePrices>('/api/platform/voice/price');
  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />;
  if (!data) return <CardSkeleton count={1} lines={4} />;
  // After a try that failed too: its answer may only have been lost, and then the list has the price. The form stays as it was typed.
  return <PriceView data={data} onTried={(saved) => void refresh().catch(saved ? retry : () => {})} />;
}

export function PriceView({ data, onTried }: { data: PlatformVoicePrices; onTried: (saved: boolean) => void }) {
  const t = useTranslations('Platform.voice.price');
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
    <ConsoleSection title={t('title')} description={t('help')} testId="voice-price" bodyClassName="flex flex-col gap-5">
      {current && <p className="text-title-3 text-foreground" data-testid="voice-price-current">{t('current', { price: rupees(current.paise) })}</p>}
      {(!walletOn || !current) && (
        <p data-testid="voice-price-not-charged" className="text-callout flex gap-2.5 rounded-control border border-amber-500/30 bg-amber-500/8 px-3 py-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          {t(walletOn ? 'noPrice' : 'switchOff')}
        </p>
      )}
      {prices.length > 0 && (
        <ConsoleTable label={t('history')} testId="voice-price-table">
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
      <PriceForm onTried={onTried} />
    </ConsoleSection>
  );
}

function PriceForm({ onTried }: { onTried: (saved: boolean) => void }) {
  const t = useTranslations('Platform.voice.price');
  const errorText = useErrorText();
  const [amount, setAmount] = useState('');
  const [day, setDay] = useState('');
  const [tomorrow] = useState(() => indiaDay(Date.now() + DAY_MS));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paise = toMinor(amount);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setSaved(false);
    setError(null);
    try {
      await platformApi('/api/platform/voice/price', { body: { paise, validFrom: day ? indiaMidnight(day) : null, reason: reason.trim() } });
      setAmount('');
      setDay('');
      setReason('');
      setSaved(true);
      onTried(true);
    } catch (e) {
      setError(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
      onTried(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="border-border flex flex-col gap-4 border-t pt-4" aria-label={t('add')}>
      <h3 className="text-callout text-foreground font-semibold">{t('add')}</h3>
      <div className="grid gap-4 sm:grid-cols-2">
        <RupeesField id="voice-price-amount" label={t('amount')} value={amount} onChange={setAmount} />
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor="voice-price-start">{t('startsOn')}</Label>
          <DatePicker id="voice-price-start" label={t('startsOn')} placeholder={t('startsNow')} value={day} onChange={setDay} min={tomorrow} variant="field" aria-describedby="voice-price-start-hint" />
          <p id="voice-price-start-hint" className="text-footnote text-muted-foreground">{t('startsHint')}</p>
          {day && <Button type="button" size="sm" variant="secondary" className="w-fit" onClick={() => setDay('')}>{t('clearStart')}</Button>}
        </div>
      </div>
      <VoiceReasonField id="voice-price-reason" value={reason} onChange={setReason} />
      <p className="text-footnote text-muted-foreground">{t('replaceHelp')}</p>
      {error ? <StatusMessage tone="error">{error}</StatusMessage> : saved ? <StatusMessage>{t('saved')}</StatusMessage> : null}
      <Button type="submit" className="w-fit" disabled={busy || paise === null || reason.trim().length < VOICE_REASON_MIN}>{t('save')}</Button>
    </form>
  );
}
