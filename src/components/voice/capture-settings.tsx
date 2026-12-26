'use client';

// ca2-a in the "Phone calls" tab of an agent: which contact fields to listen for, and whether a sure value may fill an empty field
// without staff. Its own form and save, because it has its own route and its own switch: nothing shows while that is off (404).
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import type { CaptureSettingsPage } from '@/lib/voice/captures';
import { useCan } from '@/hooks/use-can';
import { useFieldName } from './captured-field-row';
import { ChangedElsewhere } from './changed-elsewhere';

/** MAX_CAPTURE_FIELDS of lib/voice/captures.ts, which is server code; the test compares the two. */
export const MAX_FIELDS = 20;

/** 'hidden': the feature is off. */
export async function fetchCaptureSettings(fetcher: (url: string, init?: RequestInit) => Promise<Response>, agentId: string): Promise<CaptureSettingsPage | 'hidden' | 'failed'> {
  try {
    const response = await fetcher(`/api/voice/agents/${agentId}/capture`, { cache: 'no-store' });
    if (response.ok) return (await response.json()) as CaptureSettingsPage;
    return response.status === 404 ? 'hidden' : 'failed';
  } catch {
    return 'failed';
  }
}

/** The person's own choices after the options were read again: only fields that no longer exist go. */
export const keepChoices = (fields: readonly string[], options: CaptureSettingsPage['options']): string[] =>
  fields.filter((field) => options.some((option) => option.field === field));

export function CaptureSettings({ agentId }: { agentId: string }) {
  const t = useTranslations('Voice.capture.settings');
  const [page, setPage] = useState<CaptureSettingsPage | 'hidden' | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void fetchCaptureSettings(authFetch, agentId).then((result) => { if (live) setPage(result); });
    return () => { live = false; };
  }, [agentId, attempt]);
  const reload = () => { setPage(null); setAttempt((n) => n + 1); };
  if (page === null || page === 'hidden') return null;
  if (page === 'failed') return <InlineError message={t('loadFailed')} onRetry={reload} />;
  return <CaptureSettingsForm agentId={agentId} initial={page} />;
}

export function CaptureSettingsForm({ agentId, initial }: { agentId: string; initial: CaptureSettingsPage }) {
  const t = useTranslations('Voice.capture.settings');
  const tAgent = useTranslations('Voice.agentCalls');
  const nameOf = useFieldName();
  const [page, setPage] = useState(initial);
  const [fields, setFields] = useState(initial.capture.fields);
  const [autoWrite, setAutoWrite] = useState(initial.capture.auto_write);
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);
  const locked = busy || !page.can_edit;
  // Turning it on lets calls write to contacts, so the server asks for Use on contacts; anyone who may edit can turn it off.
  const mayWrite = useCan('send-messages', 'contacts');
  const saved = autoWrite === page.capture.auto_write && [...fields].sort().join() === [...page.capture.fields].sort().join();

  function show(stored: CaptureSettingsPage) {
    setPage(stored);
    setFields(stored.capture.fields);
    setAutoWrite(stored.capture.auto_write);
    setChanged(false);
  }

  async function load() {
    setBusy(true);
    const stored = await fetchCaptureSettings(authFetch, agentId);
    setBusy(false);
    if (typeof stored === 'object') show(stored);
    else toast.error(t('loadFailed'));
    return typeof stored === 'object';
  }

  async function save() {
    setBusy(true);
    const response = await authFetch(`/api/voice/agents/${agentId}/capture`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields, auto_write: autoWrite, version: page.version }),
    }).catch(() => null);
    const body = await response?.json().catch(() => null) as (CaptureSettingsPage & { code?: string }) | null;
    // A chosen field was deleted meanwhile: read the options again.
    const fresh = body?.code === 'invalid_field' ? await fetchCaptureSettings(authFetch, agentId) : null;
    setBusy(false);
    if (response?.ok && body?.capture) {
      show(body);
      toast.success(t('saved'));
    } else if (fresh && typeof fresh === 'object') {
      // The version of the refused save stays: somebody else's list is not to be overwritten unseen.
      setPage({ ...fresh, version: page.version });
      setFields(keepChoices(fields, fresh.options));
      toast.error(t('fieldsChanged'));
    } else if (body?.code === 'changed_elsewhere') setChanged(true);
    else toast.error(body?.code === 'plan_required' ? tAgent('planRequired') : t('saveFailed'));
  }

  return (
    <form tabIndex={-1} aria-label={t('title')} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!locked) void save(); }} data-capture-settings>
      <fieldset className="border-border min-w-0 rounded-xl border p-3.5" aria-describedby="capture-fields-hint">
        <legend className="text-muted-foreground px-1.5 text-xs font-semibold">{t('title')}</legend>
        <p id="capture-fields-hint" className="text-muted-foreground text-xs">{t('hint', { max: MAX_FIELDS })}</p>
        {page.options.map((option) => {
          const on = fields.includes(option.field);
          return (
            <div key={option.field} className="flex min-h-11 items-center justify-between gap-3">
              <span className="min-w-0 text-sm break-words" id={`capture-field-${option.field}`}><Bdi>{nameOf(option)}</Bdi></span>
              <Switch checked={on} disabled={locked || (!on && fields.length >= MAX_FIELDS)} aria-labelledby={`capture-field-${option.field}`}
                data-capture-option={option.field}
                onCheckedChange={(next: boolean) => setFields((all) => (next ? [...all, option.field] : all.filter((field) => field !== option.field)))} />
            </div>
          );
        })}
      </fieldset>
      <div className="border-border flex items-start justify-between gap-3 rounded-xl border p-3.5">
        <div className="min-w-0 space-y-1">
          <span className="text-sm font-medium" id="capture-auto-label">{t('auto')}</span>
          <p className="text-muted-foreground text-xs" id="capture-auto-hint">{t('autoHint')}</p>
        </div>
        <Switch checked={autoWrite} disabled={locked || (!mayWrite && !page.capture.auto_write)} aria-labelledby="capture-auto-label" aria-describedby="capture-auto-hint" onCheckedChange={setAutoWrite} data-capture-auto />
      </div>
      {changed && <ChangedElsewhere busy={busy} onLoad={load} />}
      {page.can_edit && (
        <Button type="submit" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy || saved} data-capture-save>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('save')}
        </Button>
      )}
    </form>
  );
}
