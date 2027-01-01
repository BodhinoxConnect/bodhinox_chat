'use client';

// "Google Sheet" of one lead form (Forms tab, AD_LEAD_SHEET_ENABLED, admins only): the spreadsheet and tab that get one row
// for each new lead. Saving with the switch on makes the server open the sheet at Google and write the column names, so a
// wrong link or tab shows here and not at the first lead.
import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import { isSheetName, isSpreadsheetId } from '@/lib/integrations/google-sheets/api';
import type { LeadSheetRuleDto, LeadSheetSettings } from '@/lib/meta-ads/lead-sheet';

const SHEETS_URL = 'https://docs.google.com/spreadsheets/d/';

/** The spreadsheet's id in a pasted link (or the id itself); null when it is neither. */
export function spreadsheetIdOf(value: string): string | null {
  const text = value.trim();
  const id = /^https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([^/?#]+)/.exec(text)?.[1] ?? text;
  return isSpreadsheetId(id) ? id : null;
}

export interface SheetDraft { link: string; sheet: string; enabled: boolean }

export const toSheetDraft = (rule: LeadSheetRuleDto | undefined): SheetDraft => ({
  link: rule ? `${SHEETS_URL}${rule.spreadsheetId}` : '', sheet: rule?.sheet ?? '', enabled: rule?.enabled ?? true,
});

export function LeadSheetFields({ draft, disabled, onChange }: { draft: SheetDraft; disabled: boolean; onChange: (change: Partial<SheetDraft>) => void }) {
  const t = useTranslations('Ads.forms.sheet');
  const badLink = !!draft.link.trim() && !spreadsheetIdOf(draft.link);
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="lead-sheet-link">{t('link')}</Label>
        <Input id="lead-sheet-link" type="url" inputMode="url" autoComplete="off" value={draft.link} disabled={disabled} placeholder={`${SHEETS_URL}…`}
          aria-invalid={badLink} aria-describedby="lead-sheet-link-hint" onChange={(e) => onChange({ link: e.target.value })} />
        <p id="lead-sheet-link-hint" className={badLink ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{t(badLink ? 'linkInvalid' : 'linkHint')}</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="lead-sheet-tab">{t('tab')}</Label>
        <Input id="lead-sheet-tab" autoComplete="off" maxLength={100} value={draft.sheet} disabled={disabled} aria-describedby="lead-sheet-tab-hint"
          onChange={(e) => onChange({ sheet: e.target.value })} />
        <p id="lead-sheet-tab-hint" className="text-xs text-muted-foreground">{t('tabHint')}</p>
      </div>
      <div className="flex min-h-11 items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{t('enable')}</p>
          <p className="text-xs text-muted-foreground">{t('enableHint')}</p>
        </div>
        <Switch checked={draft.enabled} disabled={disabled} aria-label={t('enable')} data-testid="lead-sheet-enable"
          onCheckedChange={(checked) => onChange({ enabled: checked === true })} />
      </div>
      <p className="text-xs text-muted-foreground">{t('columnsHint')}</p>
      <p className="text-xs text-muted-foreground">{t('erasureHint')}</p>
    </div>
  );
}

/** Mounted per form (keyed by its id), so the draft starts from that form's saved rule. */
export function LeadSheetDialog({ form, settings, onClose, onChanged }: {
  form: { id: string; name: string | null };
  settings: LeadSheetSettings;
  onClose: () => void;
  onChanged: (settings: LeadSheetSettings) => void;
}) {
  const t = useTranslations('Ads.forms.sheet');
  const tReason = useTranslations('Ads.leads.sheet.reason');
  const tCommon = useTranslations('Ads.forms.followup');
  const tGoogle = useTranslations('Integrations.googleSheets');
  const confirm = useConfirm();
  const saved = settings.rules.find((rule) => rule.formId === form.id);
  const [draft, setDraft] = useState(() => toSheetDraft(saved));
  const [busy, setBusy] = useState(false);
  const spreadsheetId = spreadsheetIdOf(draft.link), sheet = draft.sheet.trim();
  // Without a Google account a rule can still be switched off.
  const ready = !!spreadsheetId && isSheetName(sheet) && (settings.connected || !draft.enabled);

  async function send(url: string, init: RequestInit): Promise<LeadSheetSettings | null> {
    setBusy(true);
    try {
      const res = await authFetch(url, init);
      const body = (await res.json().catch(() => ({}))) as LeadSheetSettings & { message?: string };
      if (res.ok) return body;
      toast.error(body.message || t('saveFailed'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
    return null;
  }

  async function save() {
    const next = await send('/api/meta-ads/leads/sheet', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ formId: form.id, enabled: draft.enabled, spreadsheetId, sheet }),
    });
    if (!next) return;
    toast.success(t('saved'));
    onChanged(next);
    onClose();
  }

  async function remove() {
    if (!(await confirm({ title: t('removeTitle'), body: t('removeBody'), confirmLabel: tCommon('remove'), destructive: true }))) return;
    if (!(await send(`/api/meta-ads/leads/sheet?formId=${encodeURIComponent(form.id)}`, { method: 'DELETE' }))) return;
    onChanged({ ...settings, rules: settings.rules.filter((rule) => rule.formId !== form.id) });
    onClose();
  }

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <SheetContent side="right" size="md" className="gap-0 p-0" data-testid="lead-sheet-dialog">
        <SheetHeader className="border-b border-border/50 pr-12">
          <SheetTitle className="wrap-anywhere">{t('title', { form: form.name || form.id })}</SheetTitle>
          <SheetDescription>{t('description')}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {!settings.connected && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-foreground">{t('notConnected')}</p>
              <AreaLink href="/settings?tab=connections" className={buttonVariants({ variant: 'outline', size: 'sm' })}>{tGoogle('connect')}</AreaLink>
            </div>
          )}
          {saved?.problem && <p role="status" className="text-sm wrap-break-word text-destructive">{t('problem', { reason: tReason(saved.problem) })}</p>}
          <LeadSheetFields draft={draft} disabled={busy} onChange={(change) => setDraft((prev) => ({ ...prev, ...change }))} />
        </div>
        <SheetFooter className="flex-row justify-end border-t border-border/50">
          {saved && <Button type="button" variant="ghost" className="mr-auto text-destructive" disabled={busy} onClick={() => void remove()}>{tCommon('remove')}</Button>}
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{tCommon('cancel')}</Button>
          <Button type="button" disabled={busy || !ready} onClick={() => void save()}>
            {busy && <Loader2 className="size-4 animate-spin" />}
            {tCommon('save')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
