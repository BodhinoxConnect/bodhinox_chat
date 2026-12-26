'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';

/** What the one button of /u/<code> does, and the button. Pressing it again after an error is safe. */
export function SmsStopForm({ code }: { code: string }) {
  const t = useTranslations('SmsStop');
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'busyServer' | 'error'>('idle');
  const stop = async () => {
    setState('busy');
    const res = await fetch(`/api/public/sms-stop/${encodeURIComponent(code)}`, { method: 'POST' }).catch(() => null);
    setState(res?.ok ? 'done' : res?.status === 429 ? 'busyServer' : 'error');
  };
  const done = state === 'done';
  return (
    <>
      {!done && <p className="text-muted-foreground">{t('help')}</p>}
      {/* There from the start: a screen reader says only what changes inside it. */}
      <p role="status" className={done ? 'font-medium' : 'sr-only'}>{done && t('done')}</p>
      {!done && <Button type="button" className="min-h-12 px-6" onClick={() => void stop()} disabled={state === 'busy'}>{t('button')}</Button>}
      {(state === 'error' || state === 'busyServer') && <p role="alert" className="text-sm text-destructive">{t(state === 'error' ? 'error' : 'tooMany')}</p>}
    </>
  );
}
