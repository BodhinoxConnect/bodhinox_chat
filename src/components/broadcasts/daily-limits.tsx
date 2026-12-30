'use client';

// Each number's own daily limit of campaign messages (backlog 79), on the Campaigns page. Nothing while the server answers 404:
// the switch is off and no number has a limit. With the switch off a limit that is set is still listed, because it stays in force.
import { useEffect, useId, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InfoHint } from '@/components/ui/info-hint';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { fetchDailyLimits, saveDailyLimit } from '@/lib/broadcasts/campaign-client';
import { DAILY_LIMIT_RANGE, type NumberDailyLimit } from '@/lib/broadcasts/daily-limit-flag';
import { wholeNumber } from './cost-cap-dialog';
import { AboveMetaNote } from './daily-limit-note';

export function DailyLimits({ isAdmin }: { isAdmin: boolean }) {
  const [numbers, setNumbers] = useState<NumberDailyLimit[] | null>(null);
  /** The numbers the open dialog is about: one to change, or all without a limit to choose from. */
  const [editing, setEditing] = useState<NumberDailyLimit[] | null>(null);
  useEffect(() => {
    let live = true;
    void fetchDailyLimits().then((next) => { if (live) setNumbers(next); });
    return () => { live = false; };
  }, []);
  if (!numbers) return null;
  return (
    <>
      <DailyLimitRows numbers={numbers} isAdmin={isAdmin} onEdit={setEditing} />
      {editing && (
        <DailyLimitDialog
          numbers={editing}
          onSave={async (id, perDay) => { setNumbers(await saveDailyLimit(id, perDay)); }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function useNumberName() {
  const tn = useTranslations('whatsappNumbers');
  return (n: NumberDailyLimit) => n.name?.trim() || n.phone || tn('unnamedNumber', { phoneNumberId: n.id.slice(0, 8) });
}

/** A row per number with a limit; admins also get one button for the numbers without. */
export function DailyLimitRows({ numbers, isAdmin, onEdit }: { numbers: NumberDailyLimit[]; isAdmin: boolean; onEdit: (numbers: NumberDailyLimit[]) => void }) {
  const t = useTranslations('Campaigns.dailyLimit');
  const tc = useTranslations('Campaigns.costCap');
  const nameOf = useNumberName();
  const limited = numbers.filter((n) => n.per_day !== null);
  const free = numbers.filter((n) => n.per_day === null);
  if (!limited.length && !(isAdmin && free.length)) return null;
  return (
    <div data-testid="campaign-daily-limits" className="flex flex-col gap-2 text-sm text-muted-foreground">
      {limited.map((n) => {
        const number = nameOf(n);
        return (
          <div key={n.id} className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 [overflow-wrap:anywhere]">{t('row', { number, used: n.used_today, limit: n.per_day ?? 0 })}</span>
              <InfoHint text={t('hint')} />
            </span>
            {isAdmin && <Button variant="outline" size="sm" aria-label={`${tc('edit')}: ${number}`} onClick={() => onEdit([n])}>{tc('edit')}</Button>}
          </div>
        );
      })}
      {isAdmin && free.length > 0 && (
        <Button variant="outline" size="sm" className="self-end" onClick={() => onEdit(free)}>{t('set')}</Button>
      )}
    </div>
  );
}

/** Mount it only while open, so it starts from the current limit. */
export function DailyLimitDialog({ numbers, onSave, onClose }: {
  numbers: NumberDailyLimit[];
  /** Rejects when it was not saved; the dialog then stays open. */
  onSave: (id: string, perDay: number | null) => Promise<void>;
  onClose: () => void;
}) {
  const t = useTranslations('Campaigns.dailyLimit');
  const tc = useTranslations('Campaigns.costCap');
  const tn = useTranslations('whatsappNumbers');
  const nameOf = useNumberName();
  const [id, setId] = useState(numbers[0].id);
  const number = numbers.find((n) => n.id === id) ?? numbers[0];
  const [value, setValue] = useState(number.per_day === null ? '' : String(number.per_day));
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const errorId = useId();
  const typed = wholeNumber(value);
  const perDay = typed !== null && typed >= DAILY_LIMIT_RANGE.min && typed <= DAILY_LIMIT_RANGE.max ? typed : null;
  const invalid = value.trim() !== '' && perDay === null;

  async function save(next: number | null) {
    setBusy(true);
    try {
      await onSave(id, next);
      onClose();
    } catch {
      toast.error(tc('saveFailed'));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">{t('title')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{t('hint')}</DialogDescription>
        </DialogHeader>
        {numbers.length > 1 ? (
          <OptionSelect aria-label={tn('picker.sendFrom')} value={id} onValueChange={setId} className="h-11"
            options={numbers.map((n) => ({ value: n.id, label: nameOf(n) }))} />
        ) : (
          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{nameOf(number)}</p>
        )}
        <div className="space-y-1.5">
          <label htmlFor={inputId} className="block text-sm text-foreground">{t('amount')}</label>
          <Input
            id={inputId}
            inputMode="numeric"
            aria-invalid={invalid}
            aria-describedby={invalid ? errorId : undefined}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="h-11 w-40 border-border bg-muted text-foreground"
          />
          {invalid && <p id={errorId} role="alert" className="text-xs text-destructive">{t('amountInvalid', DAILY_LIMIT_RANGE)}</p>}
        </div>
        {number.meta_per_day !== null && perDay !== null && perDay > number.meta_per_day && <AboveMetaNote meta={number.meta_per_day} />}
        <DialogFooter>
          {number.per_day !== null && <Button variant="outline" disabled={busy} onClick={() => save(null)}>{tc('noLimit')}</Button>}
          <Button disabled={busy || perDay === null} onClick={() => save(perDay)}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {tc('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
