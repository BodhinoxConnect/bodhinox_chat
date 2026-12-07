'use client';

// Console: the demo workspace (super_admin only). One workspace with fictional
// sample data for showing the product; it never sends a message and cannot
// connect a channel. Create it once, reset its data in one click. Both need a
// reason (10+ characters) that is recorded in the audit log.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { MonitorPlay, ShieldCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { PlatformDemo } from '@/types/platform';
import { PlatformApiError, platformApi, useErrorText } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, Facts, NoticeMessage, StatCard, StatusPill, type Notice,
} from '../../_components/console-ui';

const ERRORS = ['demo_exists', 'demo_owner_invalid', 'no_demo', 'reason_required'] as const;
const REASON_MIN = 10;

/** Sends the reason; a server from before reasons were recorded refuses any field (400 invalid), so it is retried without. */
async function postWithReason(path: string, reason: string) {
  try {
    await platformApi(path, { body: { reason } });
  } catch (error) {
    if (error instanceof PlatformApiError && error.status === 400 && error.code === 'invalid') await platformApi(path, { body: {} });
    else throw error;
  }
}

function ReasonField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const t = useTranslations('Platform.demo');
  const missing = REASON_MIN - value.trim().length;
  return (
    <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1 text-left sm:max-w-md">
      <label htmlFor="demo-reason" className="text-footnote text-muted-foreground">{t('reason')}</label>
      <Input id="demo-reason" maxLength={500} value={value} aria-describedby="demo-reason-hint" onChange={(e) => onChange(e.target.value)} />
      <p id="demo-reason-hint" className="text-footnote text-muted-foreground">
        {missing > 0 ? t('reasonMore', { count: missing }) : t('reasonHelp')}
      </p>
    </div>
  );
}
const COUNTS = ['contacts', 'conversations', 'messages', 'campaigns', 'deals', 'products', 'orders'] as const;

function DemoContent() {
  const t = useTranslations('Platform.demo');
  const [demo, setDemo] = useState<PlatformDemo | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Notice>(null);
  const [reason, setReason] = useState('');
  const errorText = useErrorText();
  const reasonOk = reason.trim().length >= REASON_MIN;

  const load = useCallback(() => platformApi<{ demo: PlatformDemo | null }>('/api/platform/demo').then((d) => setDemo(d.demo), () => setFailed(true)), []);
  useEffect(() => { void load(); }, [load]);

  async function act(path: string, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await postWithReason(path, reason.trim());
      setMessage({ text: done });
      setReason('');
      await load();
    } catch (error) {
      setMessage({ text: errorText(error, ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  const working = demo?.seed_status === 'pending' || demo?.seed_status === 'running';
  return (
    <div className="flex flex-col gap-6" data-support-area="platform.demo">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      <NoticeMessage notice={message} />
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(); }} />}
      {demo === undefined && !failed && <CardSkeleton count={1} lines={6} />}
      {demo === null && (
        <ConsoleEmpty icon={MonitorPlay} title={t('none')} body={t('noneHelp')}
          action={
            <div className="flex w-full flex-wrap items-end justify-center gap-2">
              <ReasonField value={reason} onChange={setReason} />
              <Button type="button" disabled={busy || !reasonOk} onClick={() => void act('/api/platform/demo', t('created'))}>{t('create')}</Button>
            </div>
          } />
      )}
      {demo && (
        <>
          <section className="rounded-group border-border bg-card flex flex-col gap-6 border p-5 sm:p-6" data-testid="platform-demo">
            <div className="flex flex-wrap items-start gap-4">
              <span className="bg-primary-soft-2 text-primary flex size-12 shrink-0 items-center justify-center rounded-group">
                <MonitorPlay className="size-6" aria-hidden />
              </span>
              <div className="min-w-0 flex-[1_1_16rem]">
                <h2 className="text-title-2 text-foreground flex flex-wrap items-center gap-2">
                  {demo.name}
                  {working && <StatusPill tone="blue">{t('working')}</StatusPill>}
                  {demo.seed_status === 'failed' && <StatusPill tone="red">{t('seedFailed')}</StatusPill>}
                  {!working && demo.seed_status !== 'failed' && demo.seeded_at && <StatusPill tone="green">{t('ready')}</StatusPill>}
                </h2>
                <p className="text-subhead text-muted-foreground mt-1 flex items-center gap-1.5">
                  <ShieldCheck className="size-4 shrink-0" aria-hidden />
                  {t('safety')}
                </p>
              </div>
              <Link href={`/platform/tenants/${demo.account_id}`} className={buttonVariants({ variant: 'secondary' })}>{t('openDetail')}</Link>
            </div>
            <div className="border-border flex flex-wrap items-start gap-2 border-t pt-5">
              <ReasonField value={reason} onChange={setReason} />
              <Button type="button" className="sm:mt-6" disabled={busy || working || !reasonOk} onClick={() => void act('/api/platform/demo/reset', t('resetQueued'))}>
                {t('reset')}
              </Button>
            </div>
            <Facts columns={3} className="border-border border-t pt-5 lg:grid-cols-4" items={[
              [t('linkName'), demo.slug ? `/w/${demo.slug}` : '-'],
              [t('owner'), <span key="o" className="break-all">{demo.owner_email ?? '-'}</span>],
              [t('createdOn'), <ConsoleDate key="c" value={demo.created_at} time />],
              [t('lastReset'), <ConsoleDate key="r" value={demo.seeded_at} time />],
            ]} />
          </section>
          <section aria-labelledby="demo-counts" className="flex flex-col gap-3">
            <h2 id="demo-counts" className="text-title-3 text-foreground">{t('countsTitle')}</h2>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
              {COUNTS.map((key) => <StatCard key={key} size="sm" label={t(`counts.${key}`)} value={demo.counts[key] ?? 0} />)}
            </div>
          </section>
          <p className="text-footnote text-muted-foreground">{t('loginHelp')}</p>
        </>
      )}
    </div>
  );
}

export default function PlatformDemoPage() {
  return <PlatformPermissionGate permission="demo"><DemoContent /></PlatformPermissionGate>;
}
