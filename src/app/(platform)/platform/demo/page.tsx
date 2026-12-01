'use client';

// Console: the demo workspace (super_admin only). One workspace with fictional
// sample data for showing the product; it never sends a message and cannot
// connect a channel. Create it once, reset its data in one click.

import { useCallback, useEffect, useState } from 'react';
import { MonitorPlay } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import type { PlatformDemo } from '@/types/platform';
import { errorCode, platformApi } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';

const ERRORS = ['demo_exists', 'demo_owner_invalid', 'no_demo'] as const;
const COUNTS = ['contacts', 'conversations', 'messages', 'campaigns', 'deals', 'products', 'orders'] as const;

function DemoContent() {
  const t = useTranslations('Platform.demo');
  const format = useFormatter();
  const [demo, setDemo] = useState<PlatformDemo | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => platformApi<{ demo: PlatformDemo | null }>('/api/platform/demo').then((d) => setDemo(d.demo), () => setFailed(true)), []);
  useEffect(() => { void load(); }, [load]);

  async function act(path: string, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await platformApi(path, { body: {} });
      setMessage(done);
      await load();
    } catch (error) {
      setMessage(t(`errors.${errorCode(error, ERRORS)}`));
    } finally {
      setBusy(false);
    }
  }

  if (failed) return <InlineError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(); }} />;
  if (demo === undefined) return <PageLoading />;
  const when = (value: string | null) => (value ? format.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }) : '-');
  const working = demo?.seed_status === 'pending' || demo?.seed_status === 'running';
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t('title')} subtitle={t('intro')} className="mb-0" />
      {!demo ? (
        <EmptyState icon={MonitorPlay} title={t('none')} body={t('noneHelp')}
          action={<Button type="button" disabled={busy} onClick={() => void act('/api/platform/demo', t('created'))}>{t('create')}</Button>} />
      ) : (
        <Card className="max-w-2xl">
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
              {demo.name}
              {working && <Badge variant="secondary">{t('working')}</Badge>}
              {demo.seed_status === 'failed' && <Badge variant="destructive">{t('seedFailed')}</Badge>}
            </CardTitle>
            <CardDescription>{t('safety')}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">{t('linkName')}</dt><dd>{demo.slug ? `/w/${demo.slug}` : '-'}</dd>
              <dt className="text-muted-foreground">{t('owner')}</dt><dd>{demo.owner_email ?? '-'}</dd>
              <dt className="text-muted-foreground">{t('createdOn')}</dt><dd>{when(demo.created_at)}</dd>
              <dt className="text-muted-foreground">{t('lastReset')}</dt><dd>{when(demo.seeded_at)}</dd>
            </dl>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
              {COUNTS.map((key) => (
                <div key={key} className="flex flex-col">
                  <dt className="text-muted-foreground text-xs">{t(`counts.${key}`)}</dt>
                  <dd className="font-medium">{format.number(demo.counts[key] ?? 0)}</dd>
                </div>
              ))}
            </dl>
            <p className="text-muted-foreground text-xs">{t('loginHelp')}</p>
            <Button type="button" variant="outline" className="self-start" disabled={busy || working}
              onClick={() => void act('/api/platform/demo/reset', t('resetQueued'))}>
              {t('reset')}
            </Button>
          </CardContent>
        </Card>
      )}
      {message && <p role="status" className="text-sm">{message}</p>}
    </div>
  );
}

export default function PlatformDemoPage() {
  return <PlatformPermissionGate permission="demo"><DemoContent /></PlatformPermissionGate>;
}
