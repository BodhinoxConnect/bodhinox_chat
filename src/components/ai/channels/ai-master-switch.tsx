'use client';

// The main switch under Khaga on AI → Agents: a capsule that says "AI answers customers: On", with a green
// light while it does (ai_configs.is_active, through PATCH /api/ai/channels { ai_active }).

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import type { AiChannelsView } from '@/lib/ai/agent-accounts-view';

export function AiMasterSwitch({ view, onChange, onOpenSetup }: {
  view: AiChannelsView;
  onChange: (view: AiChannelsView) => void;
  onOpenSetup?: () => void;
}) {
  const t = useTranslations('AiStudio.master');
  const [busy, setBusy] = useState(false);
  const on = view.ai_active && view.configured;

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      const res = await authFetch('/api/ai/channels', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ai_active: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.view) { toast.error(data.error ?? t('failed')); return; }
      onChange(data.view);
      toast.success(t(next ? 'toastOn' : 'toastOff'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };

  const hint = !view.configured ? t('notSetUp') : !view.plan_ai ? t('plan') : on ? t('hintOn') : t('hintOff');
  return (
    <div className="mx-auto flex w-full max-w-[540px] items-center gap-3 rounded-[28px] border border-separator bg-grouped-surface py-3 ps-5 pe-4 text-start">
      <span aria-hidden className="relative flex size-2.5 shrink-0">
        {on && <span className="absolute inset-0 rounded-full bg-emerald-500/60 motion-safe:animate-ping [animation-duration:2.4s]" />}
        <span className={cn('relative size-2.5 rounded-full transition-colors duration-300', on ? 'bg-emerald-500' : 'bg-muted-foreground/50')} />
      </span>
      <span className="min-w-0 flex-1 leading-snug">
        <span id="ai-master-label" className="block text-[15px] font-semibold">{t('line', { state: on ? t('on') : t('off') })}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
      {!view.configured && view.can_edit && onOpenSetup && (
        <Button type="button" size="sm" variant="outline" onClick={onOpenSetup}>{t('openSetup')}</Button>
      )}
      <Switch checked={on} aria-labelledby="ai-master-label"
        disabled={busy || !view.can_edit || (!on && (!view.configured || !view.plan_ai))}
        onCheckedChange={(next: boolean) => void toggle(next)} />
    </div>
  );
}
