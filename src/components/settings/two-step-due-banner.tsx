'use client';

// v1.4-q: shown to a member who has not set up two-step login while their workspace's 7-day grace runs (the session
// response then carries mfaDueAt). "Later" hides it for this browser tab only.
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Button, buttonVariants } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import { mfaTeamEnforcementUiEnabled } from '@/lib/auth/mfa-config';
import { useFormatter } from '@/lib/format/use-formatter';

const LATER_KEY = 'bodhinox:two-step-later';

export function TwoStepDueBanner() {
  const t = useTranslations('Settings.security.twoStepDue');
  const format = useFormatter();
  const [dueAt, setDueAt] = useState<string | null>(null);

  useEffect(() => {
    if (!mfaTeamEnforcementUiEnabled()) return;
    let live = true;
    authFetch('/api/auth/session', { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        const due = body?.session?.mfaDueAt;
        if (!live || typeof due !== 'string') return;
        let later: string | null = null;
        try {
          later = window.sessionStorage.getItem(LATER_KEY);
        } catch {
          later = null;
        }
        if (later !== due) setDueAt(due);
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  if (!dueAt) return null;
  const later = () => {
    try {
      window.sessionStorage.setItem(LATER_KEY, dueAt);
    } catch {
      // Storage unavailable: hiding for this render is enough.
    }
    setDueAt(null);
  };
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 border-b border-border bg-muted/60 px-4 py-2 text-sm">
      <span className="flex-1 text-foreground">{t('banner', { date: format.dateTime(new Date(dueAt), { dateStyle: 'medium' }) })}</span>
      <Link href="/mfa?next=/dashboard" className={buttonVariants({ size: 'sm' })}>{t('setUp')}</Link>
      <Button size="sm" variant="ghost" onClick={later}>{t('later')}</Button>
    </div>
  );
}
