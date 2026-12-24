'use client';

// /inbox/open (v2.1-k): asks the server where this number's chat is (POST keeps the number out of API URLs and logs), then goes there.
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';

/** The in-app path the server answered, or null. Only a same-site path is followed. */
export async function requestOpenPath(send: (input: string, init: RequestInit) => Promise<Response>, phone: string): Promise<string | null> {
  const response = await send('/api/inbox/open', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone }),
  });
  const body = (await response.json().catch(() => null)) as { path?: unknown } | null;
  const path = body?.path;
  return response.ok && typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') ? path : null;
}

const COMPOSE_KEY = 'bodhinox.inbox.compose';
const COMPOSE_DIGITS = /^[1-9]\d{7,14}$/;
type ComposeStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Before following '/inbox?compose=1': keeps the number for the inbox in this tab only, so it never travels in a URL. */
export function rememberComposeDigits(path: string, phone: string, store: ComposeStore): void {
  const digits = phone.replace(/\D/g, '');
  if (path.endsWith('?compose=1') && COMPOSE_DIGITS.test(digits)) store.setItem(COMPOSE_KEY, digits);
}

/**
 * The inbox's ?compose=1 (where /inbox/open sends a number without a visible chat): the remembered digits, read once and cleared, and the
 * same URL without the flag.
 */
export function composeTarget(search: URLSearchParams, basePath: string, store: ComposeStore | null): { digits: string | null; path: string } {
  const params = new URLSearchParams(search.toString());
  params.delete('compose');
  let digits: string | null = null;
  if (search.get('compose') === '1' && store) {
    const stored = store.getItem(COMPOSE_KEY);
    store.removeItem(COMPOSE_KEY);
    digits = stored && COMPOSE_DIGITS.test(stored) ? stored : null;
  }
  return { digits, path: `${basePath}${params.size ? `?${params}` : ''}` };
}

/** sessionStorage, or null where it is not there or refused. */
export function composeStore(): ComposeStore | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; } catch { return null; }
}

export function OpenByPhoneFailed() {
  const t = useTranslations('InboxOpen');
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-muted-foreground text-sm">{t('failed')}</p>
      <Link href="/inbox" className="text-primary text-sm font-medium underline-offset-4 hover:underline">{t('goToInbox')}</Link>
    </div>
  );
}

export function OpenByPhone() {
  const t = useTranslations('InboxOpen');
  const router = useRouter();
  const phone = useSearchParams().get('phone') ?? '';
  const [failed, setFailed] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    requestOpenPath(authFetch, phone).then((path) => {
      if (path) {
        const store = composeStore();
        if (store) try { rememberComposeDigits(path, phone, store); } catch { /* storage full or refused: New message opens empty */ }
        router.replace(path);
      }
      else setFailed(true);
    }, () => setFailed(true));
  }, [phone, router]);

  if (failed) return <OpenByPhoneFailed />;
  return (
    <div className="flex h-full items-center justify-center gap-2 p-6" role="status">
      <Loader2 className="text-primary size-5 animate-spin" aria-hidden />
      <span className="text-muted-foreground text-sm">{t('opening')}</span>
    </div>
  );
}
