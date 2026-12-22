'use client';

// The rupee amount of a cost cap (ie-e): the field, and the dialog that changes or removes one.
// Whole rupees on screen, paise on the server.
import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { COST_CAP_LIMITS } from '@/lib/broadcasts/cost-cap-flag';

/** Paise for whole rupees typed by a member; null when it is not a whole number in the allowed range. */
export function rupeesToMinor(text: string): number | null {
  if (!/^\d{1,8}$/.test(text.trim())) return null;
  const minor = Number(text.trim()) * 100;
  return minor >= COST_CAP_LIMITS.minMinor && minor <= COST_CAP_LIMITS.maxMinor ? minor : null;
}

export function RupeeInput({ id, value, onChange, label }: { id?: string; value: string; onChange: (value: string) => void; label: string }) {
  return (
    <span className="flex items-center gap-2 text-sm text-foreground">
      <span aria-hidden>₹</span>
      <Input
        id={id}
        inputMode="numeric"
        aria-label={label}
        aria-invalid={value !== '' && rupeesToMinor(value) === null}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 8))}
        className="h-11 w-40 border-border bg-muted text-foreground"
      />
    </span>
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
