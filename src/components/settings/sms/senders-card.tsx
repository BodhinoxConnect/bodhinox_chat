'use client';

// The DLT sender names (headers). Nothing is deleted: an archived one can be brought back.
import { useState, type FormEvent } from 'react';
import { Archive, ArchiveRestore, Loader2, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import type { SmsSenderDto } from '@/lib/sms/templates';
import { SMS_SENDER_USES, type SmsSenderUse } from '@/lib/sms/types';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsRow } from '../settings-row';
import { useSmsChange } from './sms-client';

export function SendersCard({ senders, locked, onChanged }: { senders: SmsSenderDto[]; locked: boolean; onChanged: () => void }) {
  const t = useTranslations('Sms.senders');
  const { busy, change } = useSmsChange();
  /** null: the form was not opened yet; false: closed, so the button takes the focus back. */
  const [adding, setAdding] = useState<boolean | null>(null);

  const archive = async (sender: SmsSenderDto) => {
    const archived = !sender.archived_at;
    if (!(await change('senders', 'PATCH', { id: sender.id, archived }))) return;
    toast.success(archived ? t('archivedToast') : t('restoredToast'));
    onChanged();
  };

  return (
    <SettingsGroup title={t('title')} footer={t('footer')} action={adding ? undefined : (
      <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" disabled={locked} autoFocus={adding === false} onClick={() => setAdding(true)}>
        <Plus className="size-4" aria-hidden />{t('add')}
      </Button>
    )}>
      {adding && <SenderForm onClose={() => setAdding(false)} onAdded={() => { setAdding(false); onChanged(); }} />}
      {!senders.length && !adding && <SettingsBlock><p className="text-sm text-muted-foreground">{t('none')}</p></SettingsBlock>}
      {senders.map((sender) => (
        <div key={sender.id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-2 px-4 py-2')}>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-sm font-medium text-foreground">{sender.header}</span>
            <span className="text-xs text-muted-foreground">{t(`uses.${sender.use}`)}</span>
            {sender.archived_at && <Badge variant="outline">{t('archived')}</Badge>}
          </div>
          <SettingsMoreMenu label={t('moreFor', { sender: sender.header })} actions={[sender.archived_at
            ? { label: t('restore'), icon: ArchiveRestore, disabled: busy, onSelect: () => void archive(sender) }
            : { label: t('archive'), icon: Archive, disabled: busy, onSelect: () => void archive(sender) }]} />
        </div>
      ))}
    </SettingsGroup>
  );
}

function SenderForm({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const t = useTranslations('Sms.senders');
  const { busy, change } = useSmsChange();
  const [header, setHeader] = useState('');
  const [use, setUse] = useState<SmsSenderUse>('service');
  const ok = /^[A-Za-z0-9]{3,11}$/.test(header.trim());
  const bad = header.trim() !== '' && !ok;
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!ok || busy || !(await change('senders', 'POST', { header: header.trim(), use }))) return;
    toast.success(t('addedToast'));
    onAdded();
  };
  return (
    <form className={SETTINGS_ROW_HAIRLINE} onSubmit={(event) => void add(event)}>
      <SettingsRow label={t('header')} hint={t('headerHint')} fold={false} htmlFor="sms-header" error={bad ? t('headerError') : null}>
        <Input id="sms-header" autoFocus value={header} maxLength={20} spellCheck={false} autoComplete="off" aria-invalid={bad || undefined} disabled={busy}
          onChange={(e) => setHeader(e.target.value)} />
      </SettingsRow>
      <SettingsRow label={t('use')} hint={t('useHint')} htmlFor="sms-use">
        <OptionSelect id="sms-use" value={use} disabled={busy} onValueChange={(v) => setUse(v as SmsSenderUse)}
          options={SMS_SENDER_USES.map((value) => ({ value, label: t(`uses.${value}`) }))} />
      </SettingsRow>
      <SettingsBlock className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
        <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !ok}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}{t('save')}
        </Button>
      </SettingsBlock>
    </form>
  );
}
