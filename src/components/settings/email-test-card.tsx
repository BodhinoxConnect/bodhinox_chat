'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, MailCheck } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { SettingsBlock, SettingsGroup } from './settings-row';

/**
 * Owner-only check that signup verification emails are delivered: sends one test email to the
 * owner's own address. Renders nothing for anyone else. Mounted on Settings > General.
 */
export function EmailTestCard() {
  const t = useTranslations('PasswordInput');
  const { accountRole } = useAuth();
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState('');
  if (accountRole !== 'owner') return null;

  const send = async () => {
    setTesting(true);
    setResult('');
    try {
      const response = await authFetch('/api/auth/email-test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const body = await response.json();
      setResult(response.ok ? t('deliveryAccepted') : body.error?.message ?? t('deliveryFailed'));
    } catch {
      setResult(t('deliveryFailed'));
    } finally {
      setTesting(false);
    }
  };

  return (
    <SettingsGroup
      icon={MailCheck}
      title={t('deliveryTitle')}
      footer={t('deliveryShortHint')}
      action={
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" disabled={testing} onClick={() => void send()}>
          {testing ? <Loader2 className="size-4 animate-spin" /> : null}
          {testing ? t('deliveryTesting') : t('deliverySend')}
        </Button>
      }
    >
      {result ? <SettingsBlock className="py-3"><p role="status" className="text-sm">{result}</p></SettingsBlock> : null}
    </SettingsGroup>
  );
}
