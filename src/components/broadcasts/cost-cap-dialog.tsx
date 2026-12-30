'use client';

// The rupee amount of a cost cap (ie-e): the field, and the dialog that changes or removes one.
// Whole rupees on screen, paise on the server.
import { useId, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { COST_CAP_LIMITS } from '@/lib/broadcasts/cost-cap-flag';

/** Digits, or groups of them (1,00,000 or 100,000), and at most a decimal part of zeros. */
const WHOLE_NUMBER = /^(\d+|\d{1,2}(,\d{2})*,\d{3}|\d{1,3}(,\d{3})+)(\.0*)?$/;

/** The whole number a member typed, as a plain number; null for anything else. */
export const wholeNumber = (text: string): number | null =>
  WHOLE_NUMBER.test(text.trim()) ? Number(text.trim().split('.')[0].replaceAll(',', '')) : null;

/** Paise for whole rupees typed by a member; null when it is not a whole number in the allowed range. */
export function rupeesToMinor(text: string): number | null {
  const rupees = wholeNumber(text);
  if (rupees === null) return null;
  const minor = rupees * 100;
  return minor >= COST_CAP_LIMITS.minMinor && minor <= COST_CAP_LIMITS.maxMinor ? minor : null;
}

/** Holds the text exactly as typed: dropping characters from it would change the amount ('500.00' is not 50000). */
export function RupeeInput({ id, value, onChange, label }: { id?: string; value: string; onChange: (value: string) => void; label: string }) {
  const t = useTranslations('Campaigns.costCap');
  const errorId = useId();
  const invalid = value.trim() !== '' && rupeesToMinor(value) === null;
  return (
    <div className="space-y-1">
      <span className="flex items-center gap-2 text-sm text-foreground">
        <span aria-hidden>₹</span>
        <Input
          id={id}
          inputMode="numeric"
          aria-label={label}
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="h-11 w-40 border-border bg-muted text-foreground"
        />
      </span>
      {invalid && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {t('amountInvalid', { min: COST_CAP_LIMITS.minMinor / 100, max: COST_CAP_LIMITS.maxMinor / 100 })}
        </p>
      )}
    </div>
  );
}

/** Mount it only while open, so it starts from the current amount. */
export function CostCapDialog({ title, description, currentMinor, removeLabel, onSave, onClose }: {
  title: string;
  description: string;
  currentMinor: number | null;
  removeLabel: string;
  /** Rejects with the message to show; the dialog then stays open. */
  onSave: (capMinor: number | null) => Promise<void>;
  onClose: () => void;
}) {
  const t = useTranslations('Campaigns.costCap');
  const [value, setValue] = useState(currentMinor === null ? '' : String(Math.floor(currentMinor / 100)));
  const [busy, setBusy] = useState(false);
  const minor = rupeesToMinor(value);

  async function save(capMinor: number | null) {
    setBusy(true);
    try {
      await onSave(capMinor);
      onClose();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('saveFailed'));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">{title}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{description}</DialogDescription>
        </DialogHeader>
        <RupeeInput value={value} onChange={setValue} label={t('amount')} />
        <DialogFooter>
          {currentMinor !== null && (
            <Button variant="outline" disabled={busy} onClick={() => save(null)}>{removeLabel}</Button>
          )}
          <Button disabled={busy || minor === null} onClick={() => save(minor)}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
