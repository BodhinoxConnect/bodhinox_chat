'use client';

// /device-approval — the links of the new-device emails land on /auth/callback, which keeps the token in an
// HttpOnly cookie and 303s here (v1.4-p). Opening the page changes nothing: approving the device, or signing out
// everywhere and resetting the password, takes a click (a POST). The server decides what the link may do; the
// address bar does not. Not gated by the proxy: visitors here are often signed out.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { Loader2, MailX, ShieldAlert, ShieldCheck } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { createAuthClient, type DeviceLink } from '@/lib/auth/client';
import { useFormatter } from '@/lib/format/use-formatter';
import { countryName } from '@/lib/geo/country';

type Status = 'checking' | 'ready' | 'approved' | 'expired';

export default function DeviceApprovalPage() {
  const t = useTranslations('DeviceApprovalPage');
  const locale = useLocale();
  const format = useFormatter();
  const [status, setStatus] = useState<Status>('checking');
  const [link, setLink] = useState<DeviceLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void createAuthClient().deviceLink().then((found) => {
      if (!live) return;
      setLink(found);
      setStatus(found ? 'ready' : 'expired');
    });
    return () => { live = false; };
  }, []);

  const confirm = async () => {
    if (!link) return;
    setError(null);
    setBusy(true);
    const client = createAuthClient();
    const result = link.action === 'approve' ? await client.approveDevice() : await client.blockDevice();
    if (!result.error && link.action === 'block') {
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- deliberate full reload: the sessions just ended
      window.location.assign('/reset-password');
      return;
    }
    setBusy(false);
    if (!result.error) setStatus('approved');
    else if (result.error.code === 'link_invalid') setStatus('expired');
    else setError(result.error.code === 'rate_limited' ? t('rateLimited') : t('failed'));
  };

  const approve = link?.action === 'approve';
  const view = {
    checking: null,
    ready: approve
      ? { Icon: ShieldCheck, title: t('approveTitle'), desc: t('approveDesc') }
      : { Icon: ShieldAlert, title: t('blockTitle'), desc: t('blockDesc') },
    approved: { Icon: ShieldCheck, title: t('doneTitle'), desc: t('doneDesc') },
    expired: { Icon: MailX, title: t('expiredTitle'), desc: t('expiredDesc') },
  }[status];

  return (
    <div className="bg-background flex min-h-screen items-center justify-center px-4">
      {!view ? (
        <div role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          {t('checking')}
        </div>
      ) : (
        <Card className="border-border bg-card w-full max-w-md">
          <CardHeader className="items-center text-center">
            <div className="bg-primary/10 mb-2 flex h-12 w-12 items-center justify-center rounded-xl">
              <view.Icon className="text-primary h-6 w-6" aria-hidden />
            </div>
            <CardTitle className="text-foreground text-xl">{view.title}</CardTitle>
            <CardDescription className="text-muted-foreground">{view.desc}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {status === 'ready' && link ? (
              <>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">{t('device')}</dt>
                  <dd>{[link.browser, link.os].filter(Boolean).join(' · ') || t('unknown')}</dd>
                  <dt className="text-muted-foreground">{t('time')}</dt>
                  <dd>{format.dateTime(new Date(link.requestedAt), { dateStyle: 'medium', timeStyle: 'short' })}</dd>
                  <dt className="text-muted-foreground">{t('country')}</dt>
                  <dd>{link.country ? countryName(locale, link.country) : t('unknown')}</dd>
                </dl>
                {error && (
                  <p role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-400">
                    {error}
                  </p>
                )}
                <Button className="h-10 w-full" variant={approve ? 'default' : 'destructive'} disabled={busy} onClick={() => void confirm()}>
                  {busy ? t('working') : approve ? t('approveButton') : t('blockButton')}
                </Button>
              </>
            ) : (
              <Link href="/login">
                <Button variant={status === 'approved' ? 'default' : 'outline'} className="h-10 w-full">
                  {status === 'approved' ? t('signIn') : t('backToSignIn')}
                </Button>
              </Link>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
