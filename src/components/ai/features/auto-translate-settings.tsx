'use client';

// Under Translation on the AI page (v3.4-c): "Translate every incoming message", what it would cost, the daily number and why it is paused.
import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { groupedControl } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import type { AutoTranslateOverview } from '@/lib/ai/auto-translate';
import { cn } from '@/lib/utils';
import { parseDailyLimit } from './features-view';
import { SUB_ROW } from './rewrite-settings';

export function AutoTranslateSettings({ overview, translationOn, on, dailyLimit, busy, onSave }: {
  overview: AutoTranslateOverview; translationOn: boolean; on: boolean; dailyLimit: number; busy: boolean;
  onSave: (patch: { auto_translate_enabled: boolean } | { auto_translate_daily_limit: number }, message: string) => Promise<boolean>;
}) {
  const t = useTranslations('AiStudio');
  const format = useFormatter();
  const [text, setText] = useState(String(dailyLimit));
  const [invalid, setInvalid] = useState(false);
  // A newly saved number replaces the typed one (React's "adjust state when a prop changes").
  const [synced, setSynced] = useState(dailyLimit);
  if (synced !== dailyLimit) {
    setSynced(dailyLimit);
    setText(String(dailyLimit));
  }
  const { messages, credits } = overview.estimate;
  const name = t('autoTranslate.name');
  const saveLimit = () => {
    const value = parseDailyLimit(text);
    setInvalid(value === null);
    if (value !== null) void onSave({ auto_translate_daily_limit: value }, t('autoTranslate.limitSaved'));
  };
  return (
    <div data-auto-translate className={cn(SUB_ROW, 'space-y-3')}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <strong className="block text-body font-medium" id="auto-translate-name">{name}</strong>
          <p className="mt-0.5 text-subhead text-muted-foreground" id="auto-translate-desc">
            {t('autoTranslate.desc')}{!translationOn && <> {t('autoTranslate.needsTranslation')}</>}
          </p>
        </div>
        <Switch className="mt-1" checked={on && translationOn} disabled={busy || !translationOn} aria-labelledby="auto-translate-name" aria-describedby="auto-translate-desc"
          onCheckedChange={(v: boolean) => void onSave({ auto_translate_enabled: v }, t(v ? 'features.turnedOn' : 'features.turnedOff', { name }))} />
      </div>
      {translationOn && (
        <>
          <p className="text-footnote text-muted-foreground">
            {/* The server counts no credits on the workspace's own AI key; any message on ours costs some. */}
            {messages > 0 && credits === 0 ? t('autoTranslate.ownKey')
              : t('autoTranslate.estimate', { messages: format.number(messages), credits: format.number(credits) })}
          </p>
          <form noValidate className="space-y-1" onSubmit={(e) => { e.preventDefault(); saveLimit(); }}>
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <Label htmlFor="auto-translate-limit" className="text-body font-normal">{t('autoTranslate.limit')}</Label>
              <div className="flex items-center gap-2">
                {text.trim() !== String(dailyLimit) && <Button type="submit" size="sm" disabled={busy}>{t('autoTranslate.save')}</Button>}
                <Input id="auto-translate-limit" inputMode="numeric" autoComplete="off" value={text} aria-invalid={invalid || undefined}
                  aria-describedby={invalid ? 'auto-translate-limit-error' : undefined}
                  className={cn(groupedControl, 'w-24 text-end tabular-nums md:text-[15px]')}
                  onChange={(e) => { setText(e.target.value); setInvalid(false); }} />
              </div>
            </div>
            {invalid && <p id="auto-translate-limit-error" role="alert" className="text-footnote font-medium text-destructive">{t('autoTranslate.limitError')}</p>}
          </form>
          <p className="text-footnote text-muted-foreground tabular-nums">{t('autoTranslate.usedToday', { count: format.number(overview.used_today) })}</p>
          {overview.paused && <p role="status" className="text-subhead text-amber-800 dark:text-amber-200">{t(`autoTranslate.paused.${overview.paused}`)}</p>}
        </>
      )}
    </div>
  );
}
