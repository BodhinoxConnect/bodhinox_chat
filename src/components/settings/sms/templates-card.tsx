'use client';

// The approved DLT templates: an admin adds, changes, tests and archives them; an agent reads the live ones.
import { useRef, useState } from 'react';
import { Archive, Pencil, Plus, Send } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { SMS_UNUSED_WARNING_DAYS } from '@/lib/sms/config';
import type { SmsSenderDto, SmsTemplateDto } from '@/lib/sms/templates';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu } from '../settings-row';
import { useSmsChange } from './sms-client';
import { TemplateForm } from './template-form';
import { closeUnlessSending, TestSms } from './test-sms';

/** One opening of the template form; `template` null: a new one. */
export interface Editing { key: number; template: SmsTemplateDto | null }
/** Closes only the form that was saved, not one opened since. */
export const closeEditing = (saved: Editing) => (now: Editing | null) => (now?.key === saved.key ? null : now);

export function TemplatesCard({ templates, senders, connected, admin, canTest, locked, onChanged }: {
  templates: SmsTemplateDto[]; senders: SmsSenderDto[]; connected: boolean; admin: boolean; canTest: boolean; locked: boolean; onChanged: () => void;
}) {
  const t = useTranslations('Sms.templates');
  const confirm = useConfirm();
  const { busy, change } = useSmsChange();
  const [editing, setEditing] = useState<Editing | null>(null);
  const openings = useRef(0);
  const [testing, setTesting] = useState<SmsTemplateDto | null>(null);
  const sending = useRef(false);
  const edit = (template: SmsTemplateDto | null) => { openings.current += 1; setEditing({ key: openings.current, template }); };
  const noSender = admin && !senders.some((s) => !s.archived_at);

  const archive = async (template: SmsTemplateDto) => {
    if (!(await confirm({ title: t('archiveTitle', { name: template.name }), body: t('archiveText'), confirmLabel: t('archive'), destructive: true }))) return;
    if (!(await change(`templates/${template.id}`, 'DELETE'))) return;
    toast.success(t('archivedToast'));
    onChanged();
  };
  const closeTest = () => { setTesting(null); onChanged(); };

  return (
    <SettingsGroup title={t('title')} footer={admin ? t('footer') : t('readOnly')} action={admin ? (
      <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" disabled={locked || noSender} onClick={() => edit(null)}>
        <Plus className="size-4" aria-hidden />{t('add')}
      </Button>
    ) : undefined}>
      {!templates.length && <SettingsBlock><p className="text-sm text-muted-foreground">{t(!admin ? 'noneAgent' : noSender ? 'senderFirst' : 'none')}</p></SettingsBlock>}
      {templates.length > 0 && noSender && <SettingsBlock><p className="text-xs text-muted-foreground">{t('senderFirst')}</p></SettingsBlock>}
      {templates.map((template) => (
        <div key={template.id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3')}>
          <div className="min-w-0 flex-[1_1_14rem] space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 break-words text-sm font-medium text-foreground">{template.name}</span>
              {template.archived_at ? <Badge variant="outline">{t('archived')}</Badge> : admin && <Badge variant={template.tested_at ? 'secondary' : 'outline'}>{t(template.tested_at ? 'tested' : 'notTested')}</Badge>}
              {template.is_code && <Badge variant="outline">{t('code')}</Badge>}
            </div>
            <p className="break-words text-xs text-muted-foreground">
              {[t(`categories.${template.category}`), template.sender_header, t('dltId', { id: template.dlt_template_id }), t('parts', { count: template.parts })].join(' · ')}
            </p>
            <p className={cn('whitespace-pre-wrap break-words text-xs text-foreground', admin && 'line-clamp-2')}>{template.body}</p>
            {template.unused_warning && <p className="text-xs text-amber-800 dark:text-amber-300">{t('unused', { days: SMS_UNUSED_WARNING_DAYS })}</p>}
          </div>
          {(admin || canTest) && !template.archived_at && (
            <div className="ms-auto flex shrink-0 items-center gap-1">
              {canTest && <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={!connected || locked} aria-label={t('testFor', { name: template.name })}
                onClick={() => setTesting(template)}>
                <Send className="size-3.5" aria-hidden />{t('test')}
              </Button>}
              {admin && <SettingsMoreMenu label={t('moreFor', { name: template.name })} actions={[
                { label: t('edit'), icon: Pencil, disabled: locked, onSelect: () => edit(template) },
                { label: t('archive'), icon: Archive, destructive: true, disabled: busy, onSelect: () => void archive(template) },
              ]} />}
            </div>
          )}
        </div>
      ))}
      {(admin || canTest) && (
        <>
          <Sheet open={editing !== null} onOpenChange={(open) => { if (!open) setEditing(null); }}>
            <SheetContent size="lg" className="overflow-y-auto">
              {editing && <TemplateForm key={editing.key} template={editing.template} senders={senders}
                onSaved={() => { setEditing(closeEditing(editing)); onChanged(); }} />}
            </SheetContent>
          </Sheet>
          <Sheet open={testing !== null} onOpenChange={(open) => closeUnlessSending(sending, closeTest)(open)}>
            <SheetContent size="md" className="overflow-y-auto">
              {testing && <TestSms key={testing.id} template={testing} onClose={closeTest} onSending={(now) => { sending.current = now; }} />}
            </SheetContent>
          </Sheet>
        </>
      )}
    </SettingsGroup>
  );
}
