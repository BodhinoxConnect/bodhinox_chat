'use client';

// /device-approval — the links of the new-device emails land on /auth/callback, which keeps the token in an
// HttpOnly cookie and 303s here (v1.4-p). Opening the page changes nothing: approving the device, or signing out
// everywhere and resetting the password, takes a click (a POST). The server decides what the link may do; the
// address bar does not. Not gated by the proxy: visitors here are often signed out.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { Loader2, MailX, ShieldAlert, ShieldCheck } from 'lucide-react';

import { AuthChecking, AuthError, AuthHeader } from '@/components/auth/auth-shell';
import { Button, buttonVariants } from '@/components/ui/button';
import { createAuthClient, type DeviceLink } from '@/lib/auth/client';
import { useFormatter } from '@/lib/format/use-formatter';
import { countryName } from '@/lib/geo/country';
import { cn } from '@/lib/utils';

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

  if (!view) return <AuthChecking icon={Loader2}>{t('checking')}</AuthChecking>;

  return (
    <>
      <AuthHeader icon={view.Icon} title={view.title}>{view.desc}</AuthHeader>
      <div className="flex flex-col gap-4">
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
            {error && <AuthError>{error}</AuthError>}
            <Button className="h-11 w-full text-[15px]" variant={approve ? 'default' : 'destructive'} disabled={busy} onClick={() => void confirm()}>
              {busy ? t('working') : approve ? t('approveButton') : t('blockButton')}
            </Button>
          </>
        ) : (
          <Link href="/login" className={cn(buttonVariants({ variant: status === 'approved' ? 'default' : 'outline' }), 'h-11 w-full text-[15px]')}>
            {status === 'approved' ? t('signIn') : t('backToSignIn')}
          </Link>
        )}
      </div>
    </>
  );
}
