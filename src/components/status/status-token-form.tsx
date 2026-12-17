'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

/** The one button of /status/confirm and /status/unsubscribe (v1.4-n). */
export function StatusTokenForm({ action, token }: { action: 'confirm' | 'unsubscribe'; token: string }) {
  const t = useTranslations(`StatusPage.${action}`);
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'invalid' | 'error'>('idle');
  const submit = async () => {
    setState('busy');
    try {
      const response = await fetch(action === 'confirm' ? '/api/public/status/confirm' : `/api/public/status/unsubscribe?t=${encodeURIComponent(token)}`, {
        method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'confirm' ? { token } : {}),
      });
      setState(response.ok ? 'done' : response.status === 400 ? 'invalid' : 'error');
    } catch {
      setState('error');
    }
  };
  if (state === 'done') return <p role="status" className="font-medium">{t('done')}</p>;
  return (
    <>
      <Button type="button" className="min-h-11" onClick={() => void submit()} disabled={state === 'busy' || !token}>{t('button')}</Button>
      {(state === 'invalid' || !token) && <p role="alert" className="text-destructive text-sm">{t('invalid')}</p>}
      {state === 'error' && <p role="alert" className="text-destructive text-sm">{t('error')}</p>}
    </>
  );
}
