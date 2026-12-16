'use client';

// The first line of AI → Agents: "AI answers customers: On" with the master
// switch (ai_configs.is_active), through PATCH /api/ai/channels { ai_active }.

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { Switch } from '@/components/ui/switch';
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
    <GroupedList>
      <GroupedListRow
        title={<span id="ai-master-label" className="font-semibold">{t('line', { state: on ? t('on') : t('off') })}</span>}
        subtitle={<span className="whitespace-normal">{hint}</span>}
        trailing={(
          <span className="flex items-center gap-2">
            {!view.configured && view.can_edit && onOpenSetup && (
              <Button type="button" size="sm" variant="outline" onClick={onOpenSetup}>{t('openSetup')}</Button>
            )}
            <Switch checked={on} aria-labelledby="ai-master-label"
              disabled={busy || !view.can_edit || (!on && (!view.configured || !view.plan_ai))}
              onCheckedChange={(next: boolean) => void toggle(next)} />
          </span>
        )} />
    </GroupedList>
  );
}
