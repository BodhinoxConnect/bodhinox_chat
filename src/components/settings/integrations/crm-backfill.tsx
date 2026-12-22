'use client';

// "Send existing contacts" (left-b): how many contacts a run would send and which fields, then Start, the progress and Stop.
import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { authFetch } from '@/lib/auth/client';
import { CRM_BACKFILL_STOP_CODES, CRM_PROVIDER_NAMES, type CrmBackfillPreview, type CrmProvider } from '@/lib/integrations/crm/providers';
import { useCrmErrorText } from './crm-card';

/** How often a running run is read again while the sheet is open. */
const POLL_MS = 5000;

export function CrmBackfillSheet({ provider, open, onClose }: { provider: CrmProvider; open: boolean; onClose: () => void }) {
  const t = useTranslations('Crm.backfill');
  const name = CRM_PROVIDER_NAMES[provider];
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pe-8">
          <SheetTitle>{t('title', { provider: name })}</SheetTitle>
          <SheetDescription>{t('text', { provider: name })}</SheetDescription>
        </SheetHeader>
        {open && <Backfill provider={provider} />}
      </SheetContent>
    </Sheet>
  );
}

function Backfill({ provider }: { provider: CrmProvider }) {
  const errorText = useCrmErrorText();
  const [data, setData] = useState<CrmBackfillPreview | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = useCallback(() => authFetch(`/api/integrations/crm/${provider}/backfill`, { cache: 'no-store' })
    .then(async (res) => {
      const json = await res.json().catch(() => ({}));
      if (res.ok) setData(json as CrmBackfillPreview);
      setFailed(res.ok ? null : errorText(json.code));
    })
    .catch(() => setFailed(errorText(null))), [provider, errorText]);
  useEffect(() => { void load(); }, [load]);
  const running = data?.run?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  if (failed) return <InlineError message={failed} onRetry={() => void load()} />;
  if (!data) return <PageLoading rows={4} />;
  return <CrmBackfillView provider={provider} data={data} onChanged={load} />;
}

export function CrmBackfillView({ provider, data, onChanged }: { provider: CrmProvider; data: CrmBackfillPreview; onChanged: () => Promise<void> }) {
  const t = useTranslations('Crm.backfill');
  const errorText = useCrmErrorText();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const name = CRM_PROVIDER_NAMES[provider];
  const { run } = data;
  const running = run?.status === 'running';

  const send = async (method: 'POST' | 'DELETE', done: string) => {
    setBusy(true);
    try {
      const res = await authFetch(`/api/integrations/crm/${provider}/backfill`, { method });
      // 404 on Stop: the run finished a moment ago.
      if (res.ok) toast.success(done);
      else if (method === 'POST' || res.status !== 404) toast.error(errorText((await res.json().catch(() => ({}))).code));
      await onChanged();
    } catch {
      toast.error(errorText(null));
    } finally {
      setBusy(false);
    }
  };
  const start = async () => {
    const fields = [t('fieldsCore'), ...data.fields.custom.map((field) => field.name)].join(', ');
    if (await confirm({ title: t('confirmTitle', { provider: name }), body: t('confirmText', { count: data.will_send, provider: name, fields }) }))
      await send('POST', t('started'));
  };

  const code = CRM_BACKFILL_STOP_CODES.find((known) => known === run?.stop_code);
  // The limit was reached with the very last contact: there is no rest to send.
  const ended = !run || running ? null : code && !(code === 'cap_reached' && data.eligible === 0) ? t(`stopCodes.${code}`, { provider: name }) : t('done', { queued: run.queued });
  return (
    <div className="space-y-4 text-sm">
      {running ? (
        <div className="space-y-2" role="status">
          <p className="flex items-center gap-2 font-medium"><Loader2 className="size-4 animate-spin" aria-hidden="true" />{t('progress', { queued: run.queued, cap: run.cap })}</p>
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => void send('DELETE', t('stopped'))}>{t('stop')}</Button>
          <p className="text-xs text-muted-foreground">{t('stopNote')}</p>
        </div>
      ) : (
        <div className="space-y-1">
          <p className="font-medium">{t('count', { count: data.eligible })}</p>
          <p className="text-xs text-muted-foreground">{data.eligible ? t('cap', { cap: data.cap }) : t('empty')}</p>
        </div>
      )}
      {ended && <p className="text-muted-foreground">{ended}</p>}
      {(running || run) && <p className="text-xs text-muted-foreground">{t('viewLog')}</p>}
      <div className="space-y-1">
        <h3 className="font-medium">{t('fieldsTitle')}</h3>
        <ul className="divide-y divide-separator rounded-group border border-separator bg-grouped-surface">
          <li className="px-4 py-3">{t('fieldsCore')}</li>
          {data.fields.custom.map((field) => <li key={field.target} className="px-4 py-3 break-words">{t('fieldRow', { name: field.name, target: field.target })}</li>)}
        </ul>
        <p className="text-xs text-muted-foreground">{t('notes', { provider: name })}</p>
      </div>
      {!running && data.will_send > 0 && (
        <Button type="button" className="min-h-11 w-full sm:min-h-9" disabled={busy} onClick={() => void start()}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {t('send', { count: data.will_send })}
        </Button>
      )}
    </div>
  );
}
