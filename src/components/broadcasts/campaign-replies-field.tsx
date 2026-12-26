'use client';

import { useTranslations } from 'next-intl';
import { InfoHint } from '@/components/ui/info-hint';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { REPLY_MODES, type ReplyMode, type ReplyRouting } from '@/lib/broadcasts/reply-routing-flag';
import { assignBody, assignValue, type AssignOption } from '@/lib/chat-links/assign-options';

/** The wizard's choice (backlog 71): `assign` is an AssignOption value, '' while nobody is chosen yet. */
export interface RepliesChoice { mode: ReplyMode; assign: string }

export const repliesChoice = (saved: ReplyRouting | null | undefined): RepliesChoice | null => saved ? { mode: saved.mode, assign: assignValue(saved.assignTo) } : null;
/** What travels to the server; null as usual, and while nobody is chosen. */
export function repliesBody(choice: RepliesChoice | null): ReplyRouting | null {
  const assignTo = choice && assignBody(choice.assign);
  return choice && assignTo ? { mode: choice.mode, assignTo } : null;
}

/** Who gets the chats of people who reply, and whether chats stay down in the list until then. */
export function CampaignRepliesField({ value, onChange, quiet, onQuietChange, people }: {
  value: RepliesChoice | null;
  onChange: (value: RepliesChoice | null) => void;
  quiet: boolean;
  onQuietChange: (quiet: boolean) => void;
  /** null while they load. */
  people: AssignOption[] | null;
}) {
  const t = useTranslations('Campaigns.replies');
  return (
    <div className="rounded-xl border border-border p-4 space-y-3 text-sm text-foreground" data-testid="campaign-replies">
      <div className="flex items-center gap-1">
        <label htmlFor="campaign-replies-mode" className="font-medium">{t('title')}</label>
        <InfoHint text={t('hint')} />
      </div>
      <OptionSelect id="campaign-replies-mode" className="h-11" value={value?.mode ?? ''}
        onValueChange={(mode) => onChange(mode ? { mode: mode as ReplyMode, assign: value?.assign ?? '' } : null)}
        options={[{ value: '', label: t('mode.usual') }, ...REPLY_MODES.map((mode) => ({ value: mode, label: t(`mode.${mode}`) }))]} />
      {value && (
        <>
          <OptionSelect aria-label={t('who')} className="h-11" value={value.assign} onValueChange={(assign) => onChange({ ...value, assign })}
            options={[
              { value: '', label: t('pick') },
              ...(people ?? []).map((p) => ({ value: p.value, label: p.name, group: t(p.kind === 'team' ? 'teams' : 'members') })),
              ...(value.assign && !people?.some((p) => p.value === value.assign) ? [{ value: value.assign, label: people ? t('gone') : '…' }] : []),
            ]} />
          <p className="text-xs text-muted-foreground">{value.mode === 'direct' ? `${t('directHint')} ${t('assignHint')}` : t('assignHint')}</p>
        </>
      )}
      <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3">
        <span className="flex items-center gap-1">
          {t('quiet')}
          <InfoHint text={t('quietHint')} />
        </span>
        <Switch checked={quiet} onCheckedChange={onQuietChange} />
      </label>
    </div>
  );
}
