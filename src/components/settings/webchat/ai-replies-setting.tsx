'use client';

// Website chat (v1.5-i): whether the AI answers this widget's visitors (off by default) and how many AI replies it may
// send per 24 hours. Shown only while WEBCHAT_AI_ENABLED is on (widget.ai_available). Each saves on its own (PATCH
// ai_replies / ai_daily_cap); the server re-checks the admin role, Origin and CSRF, and the plan's AI replies.
import { useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { WEBCHAT_AI_DAILY_CAP_DEFAULT, WEBCHAT_AI_DAILY_CAP_MAX } from '@/lib/webchat/config';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup } from '../settings-row';
import { saveWidgetRequest } from './webchat-actions';
import type { WidgetTabProps } from './widget-tabs';

export function AiRepliesSetting({ widget, canEdit, onSaved }: Pick<WidgetTabProps, 'widget' | 'canEdit' | 'onSaved'>) {
  const t = useTranslations('Webchat.settings');
  const tErrors = useTranslations('Webchat.errors');
  const [saving, setSaving] = useState(false);
  const on = widget.settings?.ai_replies === true;
  const stored = typeof widget.settings?.ai_daily_cap === 'number' ? widget.settings.ai_daily_cap : WEBCHAT_AI_DAILY_CAP_DEFAULT;
  const [cap, setCap] = useState(String(stored));

  const save = async (patch: Record<string, unknown>) => {
    setSaving(true);
    const result = await saveWidgetRequest(authFetch, widget.id, patch);
    setSaving(false);
    if (!result.ok) {
      toast.error(result.key === 'plan_limit' ? t('aiReplies.planRequired') : tErrors(result.key));
      return;
    }
    onSaved(result.value);
    toast.success(t('saved'));
  };

  const saveCap = () => {
    const value = Number(cap);
    if (!/^\d+$/.test(cap.trim()) || value < 1 || value > WEBCHAT_AI_DAILY_CAP_MAX) { setCap(String(stored)); toast.error(tErrors('invalid_request')); return; }
    if (value !== stored) void save({ ai_daily_cap: value });
  };

  return (
    <SettingsGroup title={t('aiReplies.label')}>
      <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-14 items-center gap-3 px-4 py-3')}>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{t('aiReplies.label')}</p>
          <p className="text-xs text-muted-foreground">{t('aiReplies.help')}</p>
        </div>
        <Switch checked={on} disabled={!canEdit || saving} aria-label={t('aiReplies.label')} data-testid="webchat-ai-replies"
          onCheckedChange={(next) => void save({ ai_replies: next })} />
      </div>
      {on && (
        <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-14 items-center gap-3 px-4 py-3')}>
          <div className="min-w-0 flex-1">
            <label htmlFor="webchat-ai-daily-cap" className="text-sm font-medium text-foreground">{t('aiReplies.dailyCap')}</label>
            <p className="text-xs text-muted-foreground">{t('aiReplies.dailyCapHelp')}</p>
          </div>
          <Input id="webchat-ai-daily-cap" type="number" inputMode="numeric" min={1} max={WEBCHAT_AI_DAILY_CAP_MAX} className="w-24"
            value={cap} disabled={!canEdit || saving} data-testid="webchat-ai-daily-cap"
            onChange={(e) => setCap(e.target.value)} onBlur={saveCap}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); saveCap(); } }} />
        </div>
      )}
    </SettingsGroup>
  );
}
