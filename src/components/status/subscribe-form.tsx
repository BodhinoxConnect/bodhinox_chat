'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { baseLocale } from '@/lib/i18n/locales';

/** Asks for incident emails (v1.4-n). The answer is the same whether the address is new or known. */
export function StatusSubscribeForm() {
  const t = useTranslations('StatusPage.subscribe');
  const locale = baseLocale(useLocale());
  const [email, setEmail] = useState('');
  const [website, setWebsite] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'invalid' | 'tooMany' | 'error'>('idle');
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setState('busy');
    try {
      const response = await fetch('/api/public/status/subscribe', {
        method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, locale, website }),
      });
      setState(response.ok ? 'done' : response.status === 400 ? 'invalid' : response.status === 429 ? 'tooMany' : 'error');
    } catch {
      setState('error');
    }
  };
  if (state === 'done') return <p role="status" className="text-sm font-medium">{t('done')}</p>;
  return (
    <form onSubmit={submit} className="flex flex-col gap-2" data-testid="status-subscribe">
      <Label htmlFor="status-email">{t('email')}</Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input id="status-email" type="email" required maxLength={254} autoComplete="email" className="sm:max-w-xs" value={email}
          aria-invalid={state === 'invalid' || undefined} onChange={(e) => setEmail(e.target.value)} />
        <Button type="submit" className="min-h-11 sm:min-h-0" disabled={state === 'busy' || !email.trim()}>{t('button')}</Button>
      </div>
      {/* Hidden from people and assistive technology; a robot that fills it in is ignored by the server. */}
      <div aria-hidden className="absolute -left-[9999px] h-px w-px overflow-hidden">
        <input type="text" name="website" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
      </div>
      {(state === 'invalid' || state === 'tooMany' || state === 'error') && <p role="alert" className="text-destructive text-sm">{t(state)}</p>}
    </form>
  );
}
