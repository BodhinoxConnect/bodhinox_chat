'use client';

/**
 * v2.4-e1: the sign-up block on the link-in-bio page (/s/<handle>/links), shown only while LINK_PAGE_V2_ENABLED is on, the plan
 * has link_page_plus and the admin switched the block on. Posts to /api/public/store/<handle>/link-signup. The answer is the same
 * whether or not the address was known. `website` is a honeypot people never see.
 */
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { LINK_PAGE_LIMITS } from '@/lib/commerce/link-page-limits';

interface Props { handle: string; shopName: string; title: string | null; askPhone: boolean }

const field = 'w-full rounded-[var(--shop-radius)] border border-current/20 bg-transparent px-3 py-2 text-sm';

export function LinkSignupForm({ handle, shopName, title, askPhone }: Props) {
  const t = useTranslations('ShopPublic.linkPage.signup');
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? '');
    setState('busy');
    setError(null);
    try {
      const res = await fetch(`/api/public/store/${handle}/link-signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: text('email'), name: text('name') || undefined, phone: askPhone ? text('phone') || undefined : undefined,
          consent: form.get('consent') === 'on', website: text('website'),
        }),
      });
      if (res.ok) { setState('done'); return; }
      const data = (await res.json().catch(() => ({}))) as { code?: string };
      setError(res.status === 429 ? t('tooMany') : data.code === 'consent_required' ? t('consentRequired') : t('invalid'));
    } catch {
      setError(t('invalid'));
    }
    setState('idle');
  };

  if (state === 'done') return <p className="w-full rounded-[var(--shop-radius)] border border-[var(--shop-primary)] px-4 py-3 text-sm" role="status">{t('thanks')}</p>;

  return (
    <form onSubmit={(e) => void submit(e)} className="flex w-full flex-col gap-3 text-left" aria-labelledby="link-signup-heading">
      <h2 id="link-signup-heading" className="text-lg font-semibold" style={{ fontFamily: 'var(--shop-font-heading)' }}>{title ?? t('heading')}</h2>
      <label className="flex flex-col gap-1 text-sm">{t('email')}
        <input name="email" type="email" required autoComplete="email" maxLength={LINK_PAGE_LIMITS.signupEmail} className={field} />
      </label>
      <label className="flex flex-col gap-1 text-sm">{t('name')}
        <input name="name" type="text" autoComplete="name" maxLength={LINK_PAGE_LIMITS.signupName} className={field} />
      </label>
      {askPhone && (
        <label className="flex flex-col gap-1 text-sm">{t('phone')}
          <input name="phone" type="tel" autoComplete="tel" inputMode="tel" maxLength={20} placeholder="+91..." className={field} />
        </label>
      )}
      {/* Honeypot: hidden from people and screen readers; a bot that fills it gets the normal answer and nothing is saved. */}
      <input name="website" type="text" tabIndex={-1} aria-hidden="true" autoComplete="off" className="absolute -left-[9999px] h-px w-px opacity-0" />
      <label className="flex items-start gap-2 text-sm">
        <input name="consent" type="checkbox" required className="mt-1" />
        <span>{t('consent', { shop: shopName })}</span>
      </label>
      {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
      <button type="submit" disabled={state === 'busy'}
        className="flex min-h-12 w-full items-center justify-center rounded-[var(--shop-radius)] bg-[var(--shop-primary)] px-4 py-3 text-sm font-semibold text-[var(--shop-on-primary)] disabled:opacity-60">
        {state === 'busy' ? <Loader2 className="size-5 animate-spin" aria-hidden /> : t('submit')}
      </button>
    </form>
  );
}
