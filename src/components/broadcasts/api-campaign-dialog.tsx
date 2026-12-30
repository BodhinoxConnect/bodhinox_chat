'use client';

// Create an API campaign: a name and an approved template. Recipients are
// added later through POST /api/v1/broadcasts/{id}/recipients.

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GroupedList, GroupedListField, groupedInput, groupedSelect } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { authFetch } from '@/lib/auth/client';
import { NUMBER_NOT_ALLOWED } from '@/lib/auth/errors';
import { createClient } from '@/lib/data/client';
import { campaignSendFrom, NumberSelect } from '@/components/settings/numbers/number-select';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';

export function ApiCampaignDialog({ open, onOpenChange, onCreated }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (id: string) => void;
}) {
  const t = useTranslations('Broadcasts.apiCampaign');
  const [name, setName] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [templates, setTemplates] = useState<{ id: string; name: string; language: string | null; waba_id?: string | null }[]>([]);
  const tn = useTranslations('whatsappNumbers');
  const te = useTranslations('Campaigns.actions.errors');
  const { numbers: allNumbers } = useWhatsAppNumbers();
  const defaultNumber = allNumbers.find((n) => n.is_default);
  // null = the workspace default number.
  const [chosenNumberId, setFromNumberId] = useState<string | null>(null);
  // A template is approved per WhatsApp Business Account: only numbers in its WABA can send it.
  const templateWaba = templates.find((tpl) => tpl.id === templateId)?.waba_id ?? null;
  const { numbers, from: fromNumberId, noDefault } = campaignSendFrom(allNumbers, allNumbers.filter((n) => !templateWaba || !n.waba_id || n.waba_id === templateWaba), chosenNumberId);
  const [busy, setBusy] = useState(false);
  const ready = !busy && !!name.trim() && !!templateId;

  useEffect(() => {
    if (!open) return;
    createClient().from('message_templates').select('id,name,language,waba_id,template_kind').eq('status', 'APPROVED').order('name')
      .then(({ data }) => setTemplates((data ?? []).filter((tpl: { template_kind?: unknown }) => !isProductTemplateKind(tpl.template_kind))));
  }, [open]);

  async function create() {
    setBusy(true);
    try {
      const res = await authFetch('/api/broadcasts/api-campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), templateId, ...(fromNumberId ? { whatsappConfigId: fromNumberId } : {}) }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.code === NUMBER_NOT_ALLOWED ? te(NUMBER_NOT_ALLOWED) : payload.error || t('createFailed'));
        return;
      }
      onOpenChange(false);
      setName('');
      setTemplateId('');
      setFromNumberId(null);
      onCreated(payload.id);
    } catch {
      toast.error(t('createFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-support-area="campaigns.broadcasts.api-campaign" className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
        <DialogHeader className="px-4 pt-4 pb-3">
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); if (ready) void create(); }} className="flex min-h-0 flex-col">
          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto border-y border-separator bg-muted/40 px-4 py-4">
            <GroupedList>
              <GroupedListField htmlFor="api-campaign-name" label={t('name')}>
                <Input id="api-campaign-name" value={name} maxLength={200} placeholder={t('namePlaceholder')} autoComplete="off" onChange={(e) => setName(e.target.value)} className={groupedInput} />
              </GroupedListField>
              <GroupedListField htmlFor="api-campaign-template" label={t('template')}>
                <OptionSelect id="api-campaign-template" value={templateId} onValueChange={setTemplateId} className={groupedSelect}
                  options={[
                    { value: '', label: t('chooseTemplate') },
                    ...templates.map((tpl) => ({ value: tpl.id, label: `${tpl.name} (${tpl.language ?? 'en_US'})` })),
                  ]} />
              </GroupedListField>
              {allNumbers.length > 1 && (
                <GroupedListField htmlFor="api-campaign-send-from" label={tn('picker.sendFrom')}>
                  <NumberSelect
                    id="api-campaign-send-from"
                    numbers={numbers}
                    value={fromNumberId}
                    onChange={setFromNumberId}
                    emptyLabel={noDefault ? null : defaultNumber ? tn('picker.defaultNumber', { name: numberLabel(defaultNumber, tn) }) : tn('picker.defaultNumberUnset')}
                    className={groupedSelect}
                  />
                </GroupedListField>
              )}
            </GroupedList>
          </div>
          <DialogFooter className="m-0 border-t-0 bg-transparent">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('cancel')}</Button>
            <Button type="submit" disabled={!ready}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t('create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
