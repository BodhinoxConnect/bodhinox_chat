'use client';

// ca2-b in the "Phone calls" tab of an agent: what the AI may do during a call. Its own form and save, as the captured details beside
// it, because it has its own route and its own switch: nothing shows while that is off (404). The server decides again on every save.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import type { ActionSettingsPage } from '@/lib/voice/actions/settings';
import { ChangedElsewhere } from './changed-elsewhere';

/** 'hidden': the feature is off. */
export async function fetchActionSettings(fetcher: (url: string, init?: RequestInit) => Promise<Response>, agentId: string): Promise<ActionSettingsPage | 'hidden' | 'failed'> {
  try {
    const response = await fetcher(`/api/voice/agents/${agentId}/actions`, { cache: 'no-store' });
    if (response.ok) return (await response.json()) as ActionSettingsPage;
    return response.status === 404 ? 'hidden' : 'failed';
  } catch {
    return 'failed';
  }
}

export function ActionSettings({ agentId }: { agentId: string }) {
  const t = useTranslations('Voice.actions');
  const [page, setPage] = useState<ActionSettingsPage | 'hidden' | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void fetchActionSettings(authFetch, agentId).then((result) => { if (live) setPage(result); });
    return () => { live = false; };
  }, [agentId, attempt]);
  const reload = () => { setPage(null); setAttempt((n) => n + 1); };
  if (page === null || page === 'hidden') return null;
  if (page === 'failed') return <InlineError message={t('loadFailed')} onRetry={reload} />;
  return <ActionSettingsForm agentId={agentId} initial={page} />;
}

const same = (a: readonly string[], b: readonly string[]) => [...a].sort().join() === [...b].sort().join();

export function ActionSettingsForm({ agentId, initial }: { agentId: string; initial: ActionSettingsPage }) {
  const t = useTranslations('Voice.actions');
  const tAgent = useTranslations('Voice.agentCalls');
  const [page, setPage] = useState(initial);
  const [actions, setActions] = useState(initial.actions);
  const [busy, setBusy] = useState(false);
  const locked = busy || !page.can_edit;
  // After a lost reply and a failed read nobody knows what the server holds: Save stays possible, whatever is chosen.
  const [unsure, setUnsure] = useState(false);
  const [changed, setChanged] = useState(false);
  const saved = !unsure && same(actions, page.actions);

  async function load() {
    setBusy(true);
    const stored = await fetchActionSettings(authFetch, agentId);
    setBusy(false);
    if (typeof stored !== 'object') {
      toast.error(t('loadFailed'));
      return false;
    }
    setPage(stored);
    setActions(stored.actions);
    setUnsure(false);
    setChanged(false);
    return true;
  }

  async function save() {
    setBusy(true);
    const response = await authFetch(`/api/voice/agents/${agentId}/actions`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actions, version: page.version }),
    }).catch(() => null);
    const body = await response?.json().catch(() => null) as (ActionSettingsPage & { code?: string }) | null;
    const done = response?.ok && body?.actions ? body : null;
    // Not saved, or saved with the reply lost, or the member's role changed: read again what is true now.
    const read = done ?? await fetchActionSettings(authFetch, agentId);
    const now = typeof read === 'object' ? read : null;
    setBusy(false);
    setUnsure(now === null);
    if (now) {
      // Not saved: the version of these choices stays, so that a second press cannot overwrite somebody else's list unseen.
      setPage(done || same(now.actions, actions) ? now : { ...now, version: page.version });
      // Choices that can no longer be saved go; other unsaved choices stay.
      if (done || !now.can_edit) setActions(now.actions);
    }
    const stored = now !== null && same(now.actions, actions);
    // Choices of a member who may no longer edit were replaced above, so there is nothing to load.
    const elsewhere = !stored && body?.code === 'changed_elsewhere' && now?.can_edit !== false;
    setChanged(elsewhere);
    if (stored) toast.success(t('saved'));
    else if (!elsewhere) toast.error(body?.code === 'plan_required' ? tAgent('planRequired') : t(response?.status === 403 ? 'notAllowed' : 'saveFailed'));
  }

  return (
    <form tabIndex={-1} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!locked) void save(); }} aria-labelledby="call-actions-title" data-action-settings>
      <div className="space-y-1">
        <h3 id="call-actions-title" className="text-sm font-medium">{t('title')}</h3>
        <p className="text-muted-foreground text-xs">{t('intro')}</p>
        <p className="text-muted-foreground text-xs">{t('channels')}</p>
      </div>
      {([false, true] as const).map((write) => (
        <fieldset key={String(write)} className="border-border min-w-0 space-y-3 rounded-xl border p-3.5" data-action-group={write ? 'writes' : 'reads'}>
          <legend className="text-muted-foreground px-1.5 text-xs font-semibold">{t(write ? 'writes' : 'reads')}</legend>
          {page.options.filter((option) => option.write === write).map(({ name, available, can_turn_on }) => {
            const on = actions.includes(name);
            // Without can_edit nothing can be changed, and the tab says so once at its top.
            const reason = !available ? t('unavailable') : page.can_edit && !can_turn_on ? t('notPermitted') : null;
            const id = `call-action-${name}`;
            return (
              <div key={name} className="flex min-h-11 items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <span className="text-sm" id={id}>{t(`items.${name}.name`)}</span>
                  <p className="text-muted-foreground text-xs" id={`${id}-hint`}>{t(`items.${name}.hint`)}</p>
                  {reason && <p className="text-xs font-medium" id={`${id}-reason`} data-action-reason={name}>{reason}</p>}
                </div>
                {/* Off is always allowed, and so is back to what is saved. */}
                <Switch checked={on} disabled={locked || (reason !== null && !on && !page.actions.includes(name))} aria-labelledby={id}
                  aria-describedby={reason ? `${id}-hint ${id}-reason` : `${id}-hint`} data-action-option={name}
                  onCheckedChange={(next: boolean) => setActions((all) => (next ? [...all, name] : all.filter((other) => other !== name)))} />
              </div>
            );
          })}
        </fieldset>
      ))}
      {changed && <ChangedElsewhere busy={busy} onLoad={load} />}
      {page.can_edit && (
        <Button type="submit" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy || saved} data-action-save>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('save')}
        </Button>
      )}
    </form>
  );
}
