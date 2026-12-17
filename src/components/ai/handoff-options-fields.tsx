'use client';

// What an AI agent does when it hands a chat to a person (v1.5-c): the message the customer gets first, and who gets
// the chat. Shared by the agent editor and the setup wizard, and shown only while the deployment offers it
// (`fallback_available`). The rules are in src/lib/ai/handoff-options.ts; the parent saves.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { fetchAccountMembers, memberLabel } from '@/lib/account/members';
import {
  HANDOFF_MESSAGE_MAX_CHARS, HANDOFF_MESSAGE_MODES, HANDOFF_TARGETS, INSTAGRAM_MESSAGE_MAX_BYTES, utf8Bytes,
  type HandoffMessageMode, type HandoffOptions, type HandoffOptionsError, type HandoffTarget,
} from '@/lib/ai/handoff-options';
import type { AccountMember } from '@/types';

const trigger = 'min-h-11 w-full sm:min-h-9';
const MODE_LABEL = { off: 'modeNone', workspace: 'modeWorkspace', custom: 'modeCustom' } as const;
const TARGET_LABEL = { default: 'toDefault', person: 'toPerson', queue: 'toQueue', last_handler: 'toLastHandler' } as const;

export function HandoffOptionsFields({ value, onChange, disabled, error, idPrefix, showInstagramNote }: {
  value: HandoffOptions;
  onChange: (value: HandoffOptions) => void;
  disabled?: boolean;
  error?: HandoffOptionsError | null;
  idPrefix: string;
  /** The agent may answer on Instagram, where a long own message does not fit. */
  showInstagramNote?: boolean;
}) {
  const t = useTranslations('AiHandoffOptions');
  // Null until loaded: a stored person is not called a former member before that.
  const [members, setMembers] = useState<AccountMember[] | null>(null);
  const needMembers = value.to === 'person';
  useEffect(() => {
    if (!needMembers) return;
    let live = true;
    void fetchAccountMembers().then((all) => {
      if (live) setMembers(all.filter((m) => m.role === 'owner' || m.role === 'admin' || m.role === 'agent'));
    });
    return () => { live = false; };
  }, [needMembers]);

  const set = (patch: Partial<HandoffOptions>) => onChange({ ...value, ...patch });
  const text = value.message.replace(/\r\n/g, '\n').trim();
  const messageError = error === 'message_empty' || error === 'message_content' ? t(`errors.${error}`)
    : error === 'message_too_long' ? t('errors.message_too_long', { max: HANDOFF_MESSAGE_MAX_CHARS }) : null;
  const personName = (id: string) => {
    const member = members?.find((m) => m.user_id === id);
    // An empty list is a failed load (there is always an owner), so nobody is called a former member then.
    return member ? memberLabel(member) : members?.length ? t('formerMember') : '';
  };

  return (
    <div className="space-y-4" data-testid="handoff-options">
      <h3 className="text-sm font-semibold">{t('title')}</h3>
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t('messageLabel')}</p>
        <SegmentedControl<HandoffMessageMode>
          aria-label={t('messageLabel')}
          value={value.mode}
          onValueChange={(mode) => set({ mode })}
          options={HANDOFF_MESSAGE_MODES.map((mode) => ({ value: mode, label: t(MODE_LABEL[mode]), disabled }))}
        />
        <p className="text-xs text-muted-foreground">{t('messageHint')}</p>
        {value.mode === 'workspace' && <p className="text-xs text-muted-foreground">{t('modeWorkspaceHint')}</p>}
      </div>

      {value.mode === 'custom' && (
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-message`}>{t('customLabel')}</Label>
          <Textarea id={`${idPrefix}-message`} rows={3} value={value.message} placeholder={t('customPlaceholder')} disabled={disabled}
            maxLength={HANDOFF_MESSAGE_MAX_CHARS} aria-invalid={messageError ? true : undefined} aria-describedby={`${idPrefix}-message-help`}
            onChange={(e) => set({ message: e.target.value })} />
          <div id={`${idPrefix}-message-help`} className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
            {messageError ? <span role="alert" className="font-medium text-destructive">{messageError}</span>
              : <span>{showInstagramNote && utf8Bytes(text) > INSTAGRAM_MESSAGE_MAX_BYTES ? t('instagramTooLong') : ''}</span>}
            <span className="shrink-0 tabular-nums">{t('counter', { count: [...text].length, max: HANDOFF_MESSAGE_MAX_CHARS })}</span>
          </div>
        </div>
      )}

      {value.mode !== 'off' && (
        <div className="flex items-start justify-between gap-3">
          <span className="min-w-0 text-sm">
            <span className="block font-medium" id={`${idPrefix}-sensitive`}>{t('onSensitive')}</span>
            <span className="block text-xs text-muted-foreground">{t('onSensitiveHint')}</span>
          </span>
          <Switch checked={value.onSensitive} disabled={disabled} aria-labelledby={`${idPrefix}-sensitive`}
            onCheckedChange={(v: boolean) => set({ onSensitive: v })} />
        </div>
      )}

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-to`}>{t('toLabel')}</Label>
        <Select value={value.to} disabled={disabled} onValueChange={(v) => { if (v) set({ to: v as HandoffTarget }); }}>
          <SelectTrigger id={`${idPrefix}-to`} className={trigger}>
            <SelectValue>{(v: HandoffTarget) => t(TARGET_LABEL[v])}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {HANDOFF_TARGETS.map((to) => <SelectItem key={to} value={to}>{t(TARGET_LABEL[to])}</SelectItem>)}
          </SelectContent>
        </Select>
        {value.to === 'last_handler' && <p className="text-xs text-muted-foreground">{t('toLastHandlerHint')}</p>}
        <p className="text-xs text-muted-foreground">{t('toHint')}</p>
      </div>

      {needMembers && (
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-person`}>{t('personLabel')}</Label>
          <Select value={value.userId} disabled={disabled} onValueChange={(v) => { if (v) set({ userId: v }); }}>
            <SelectTrigger id={`${idPrefix}-person`} className={trigger} aria-invalid={error === 'person_missing' ? true : undefined}>
              <SelectValue>{(v: string | null) => (v ? personName(v) : t('personPlaceholder'))}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(members ?? []).map((m) => <SelectItem key={m.user_id} value={m.user_id}>{memberLabel(m)}</SelectItem>)}
            </SelectContent>
          </Select>
          {error === 'person_missing' && <p className="text-xs font-medium text-destructive" role="alert">{t('errors.person_missing')}</p>}
        </div>
      )}
    </div>
  );
}
