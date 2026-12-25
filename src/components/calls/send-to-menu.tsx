'use client';

// v2.0-h pick a teammate for a call: "Send to…" on a ringing call, "Add teammate" on a live one (bridge-control.tsx). The
// list is asked for each time the menu opens; teammates who are not online are shown but cannot be picked.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { authFetch } from '@/lib/auth/client';

export interface Target { user_id: string; name: string | null; online: boolean }

/** undefined = still loading, null = could not be loaded. */
export function TargetList({ targets, onPick }: { targets: Target[] | null | undefined; onPick: (target: Target) => void }) {
  const t = useTranslations('Calls.transfer');
  if (targets === undefined) return <Loader2 className="mx-auto my-2 size-4 animate-spin motion-reduce:animate-none" aria-label={t('loading')} />;
  if (targets === null) return <p role="alert" className="px-2 py-1.5 text-xs text-destructive">{t('loadFailed')}</p>;
  return (
    <>
      {targets.some((target) => target.online) ? null : <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('noneOnline')}</p>}
      {targets.length ? (
        <ul className="flex max-h-60 flex-col overflow-y-auto">
          {targets.map((target) => (
            <li key={target.user_id}>
              <Button
                variant="ghost" size="sm" className="w-full justify-between" data-call-target={target.user_id}
                disabled={!target.online} onClick={() => onPick(target)}
              >
                <span className="truncate">{target.name ?? t('teammate')}</span>
                {target.online ? null : <span className="text-xs text-muted-foreground">{t('offline')}</span>}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

export function SendToMenu({ callId, label, icon, disabled, testId, className, onPick }: {
  callId: string; label: string; icon: React.ReactNode; disabled?: boolean; testId: string; className?: string; onPick: (target: Target) => void;
}) {
  const [open, setOpen] = useState(false);
  const [targets, setTargets] = useState<Target[] | null | undefined>(undefined);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setTargets(undefined);
    void (async () => {
      const response = await authFetch(`/api/calls/${callId}/targets`, { cache: 'no-store' }).catch(() => null);
      const body = response?.ok ? await response.json().catch(() => null) as { targets?: Target[] } | null : null;
      setTargets(Array.isArray(body?.targets) ? body.targets : null);
    })();
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger render={<Button variant="outline" size="sm" className={className} data-testid={testId} disabled={disabled} />}>{icon}{label}</PopoverTrigger>
      <PopoverContent className="w-60 p-1.5" aria-label={label}>
        <TargetList targets={targets} onPick={(target) => { setOpen(false); onPick(target); }} />
      </PopoverContent>
    </Popover>
  );
}
