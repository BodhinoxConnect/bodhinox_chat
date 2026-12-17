'use client';

// "Email me a code" beside a two-step code field (v1.4-q). Shown only to people whose second step is a code by
// email; for everyone else it renders nothing.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';

export function EmailCodeButton() {
  const t = useTranslations('Settings.security.emailCode');
  const [byEmail, setByEmail] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    authFetch('/api/auth/mfa', { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((answer) => { if (live) setByEmail(answer?.method === 'email'); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  const send = async () => {
    setBusy(true);
    try {
      const response = await authFetch('/api/auth/mfa-email-send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const answer = await response.json().catch(() => null);
      if (response.ok && answer?.sent === true) toast.success(t('sent'));
      else toast.error(t('failed'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  };

  if (!byEmail) return null;
  return (
    <Button type="button" variant="ghost" size="sm" className="mt-1.5 min-h-11 sm:min-h-8" disabled={busy} onClick={() => void send()}>
      {t('send')}
    </Button>
  );
}
