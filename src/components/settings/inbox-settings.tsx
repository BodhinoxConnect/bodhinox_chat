'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import {
  parseReplyTarget,
  REPLY_TARGET_MIN,
  REPLY_TARGET_MAX,
} from '@/lib/settings/reply-target';
import { Input } from '@/components/ui/input';
import { InlineError } from '@/components/ui/inline-error';
import { cn } from '@/lib/utils';
import { useSettingsDraft } from './settings-draft';
import { SettingsPanelHead } from './settings-panel-head';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsRow } from './settings-row';
import { WorkingHoursCard } from './inbox/working-hours-card';
import { HoursExceptionsCard } from './inbox/hours-exceptions-card';
import { AssignmentModeCard } from './inbox/assignment-mode-card';
import { RoutingRulesCard } from './inbox/routing-rules-card';
import { VisibilityCard } from './inbox/visibility-card';
import { AutomationPauseCard } from './inbox/automation-pause-card';
import { HandoffReminderCard } from './inbox/handoff-reminder-card';
import { ReadReceiptsCard } from './inbox/read-receipts-card';
import { DeletedMessagesCard } from './inbox/deleted-messages-card';
import { AgentNameCard } from './inbox/agent-name-card';
import { ResolveCard } from './inbox/resolve-card';
import { CloseReasonsCard } from './inbox/close-reasons-card';
import { InboxRulesCard } from './inbox/inbox-rules-card';
import { QuietMessagesCard } from './inbox/quiet-messages-card';
import { WaitReplyCard } from './inbox/wait-reply-card';
import { SpamProtectionCard } from './inbox/spam-protection-card';

/**
 * Settings › Working hours: the hours and time zone with the away reply (one save), the holding reply, then the
 * reply-time alert. Ids are the settings search's anchors (settings-index.ts).
 */
export function InboxHoursPanel() {
  const t = useTranslations('inboxSettings');
  const { canEditSettings } = useAuth();
  return (
    <div className="space-y-8" data-support-area="settings.inbox">
      <SettingsPanelHead title={t('hoursTitle')} description={t('hoursDescription')} />
      <div id="working-hours" className="scroll-mt-4" data-support-area="settings.inbox.working-hours"><WorkingHoursCard canEdit={canEditSettings} /></div>
      {/* A04: renders nothing while INBOX_WAIT_REPLY_ENABLED is off. */}
      <WaitReplyCard canEdit={canEditSettings} />
      {/* v3.0-c: renders nothing (its own #holidays wrapper included) while WORKING_HOURS_V2_ENABLED is off. */}
      <HoursExceptionsCard canEdit={canEditSettings} />
      <div id="reply-target" className="scroll-mt-4"><InboxSettings /></div>
    </div>
  );
}

/**
 * Settings › Chat assignment: automatic assignment, routing rules, what agents can see and the
 * automation pause after an agent replies. Ids are the settings search's anchors.
 */
export function InboxAssignmentPanel() {
  const t = useTranslations('inboxSettings');
  const { canEditSettings } = useAuth();
  return (
    <div className="space-y-8" data-support-area="settings.inbox">
      <SettingsPanelHead title={t('assignmentTitle')} description={t('assignmentDescription')} />
      <div id="assignment" className="scroll-mt-4"><AssignmentModeCard canEdit={canEditSettings} /></div>
      <div id="routing" className="scroll-mt-4" data-support-area="settings.inbox.routing"><RoutingRulesCard canEdit={canEditSettings} /></div>
      {/* A04: renders nothing while INBOX_RULES_ENABLED is off (the same for the quiet messages below). */}
      <InboxRulesCard canEdit={canEditSettings} />
      <div id="visibility" className="scroll-mt-4"><VisibilityCard canEdit={canEditSettings} /></div>
      <div id="automation-pause" className="scroll-mt-4"><AutomationPauseCard canEdit={canEditSettings} /></div>
      <div id="handoff-reminder" className="scroll-mt-4"><HandoffReminderCard canEdit={canEditSettings} /></div>
      {/* v1.3-q: renders nothing (its own #read-receipts wrapper included) while READ_RECEIPTS_ENABLED is off. */}
      <ReadReceiptsCard canEdit={canEditSettings} />
      {/* left-c: the same, while WHATSAPP_MESSAGE_DELETE_ENABLED is off. */}
      <DeletedMessagesCard canEdit={canEditSettings} />
      {/* A03: renders nothing while INBOX_TEAM_TOOLS_ENABLED is off. */}
      <AgentNameCard canEdit={canEditSettings} />
      {/* v3.0-a: renders nothing while RESOLVE_HANDBACK_ENABLED and RESOLVE_SUMMARY_ENABLED are both off. */}
      <ResolveCard canEdit={canEditSettings} />
      {/* A04: renders nothing while INBOX_CLOSE_TOOLS_ENABLED is off. */}
      <CloseReasonsCard canEdit={canEditSettings} />
      <QuietMessagesCard canEdit={canEditSettings} />
      {/* spam-a: renders nothing for agents, and for everyone while WHATSAPP_SPAM_PROTECTION_ENABLED is off. */}
      {canEditSettings && <SpamProtectionCard />}
    </div>
  );
}

/** The workspace reply-time target (GET/PATCH /api/account/inbox). */
export function InboxSettings() {
  const t = useTranslations('inboxSettings');
  const { accountId, canEditSettings, profileLoading } = useAuth();
  const [value, setValue] = useState('');
  const [saved, setSaved] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setSaved(null);
      try {
        const response = await authFetch('/api/account/inbox', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('load');
        const data = await response.json();
        if (!controller.signal.aborted) {
          setSaved(data.reply_target_minutes);
          setValue(String(data.reply_target_minutes));
        }
      } catch {
        // `saved` stays null: the card shows the error with Try again.
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [accountId, retry]);

  const parsed = parseReplyTarget(value);
  async function save() {
    if (!canEditSettings || saving) return;
    if (parsed === null) {
      toast.error(t('invalid'));
      return;
    }
    setSaving(true);
    try {
      const response = await authFetch('/api/account/inbox', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reply_target_minutes: parsed }),
      });
      if (!response.ok) throw new Error('save');
      const data = await response.json();
      setSaved(data.reply_target_minutes);
      setValue(String(data.reply_target_minutes));
      toast.success(t('saved'));
    } catch {
      toast.error(t('error'));
    } finally {
      setSaving(false);
    }
  }

  useSettingsDraft('inbox:reply-target', {
    dirty: canEditSettings && saved !== null && value !== String(saved),
    saving, save, discard: () => setValue(String(saved ?? '')),
  });

  const ready = !(loading || profileLoading) && saved !== null;

  return (
    <section>
      <SettingsGroup
        title={t('targetTitle')}
        footer={ready && !canEditSettings ? t('readOnly') : t('description')}
      >
        {loading || profileLoading ? (
          <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-4 px-4 py-3')} role="status" aria-label={t('loading')}>
            <div className="h-4 flex-1 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <div className="h-9 w-32 animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
          </div>
        ) : saved === null ? (
          <InlineError message={t('error')} onRetry={() => setRetry((v) => v + 1)} />
        ) : (
          <>
            <SettingsRow
              label={t('label')}
              htmlFor="reply-target"
              hint={<span id="reply-target-help">{t('help')}</span>}
              error={parsed === null ? t('invalid') : null}
            >
              <Input
                id="reply-target"
                type="number"
                min={REPLY_TARGET_MIN}
                max={REPLY_TARGET_MAX}
                step={1}
                value={value}
                disabled={!canEditSettings || saving}
                aria-describedby="reply-target-help"
                aria-invalid={parsed === null}
                onChange={(event) => setValue(event.target.value)}
              />
            </SettingsRow>
          </>
        )}
      </SettingsGroup>
    </section>
  );
}
