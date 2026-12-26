'use client';

// ca3-a: the calling balance for the screens around it. The server decides who may see it and whether it is there at all.
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { authFetch } from '@/lib/auth/client';
import type { WalletView } from '@/lib/voice/wallet/view';

/** 'hidden': calls are not charged and no money is left, or this member may not see money. */
export async function fetchWallet(): Promise<WalletView | 'hidden' | 'failed'> {
  try {
    const response = await authFetch('/api/voice/wallet', { cache: 'no-store' });
    if (response.ok) return (await response.json()) as WalletView;
    return response.status === 404 || response.status === 403 ? 'hidden' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Read once when `wanted`; null until then, and when there is nothing to show. */
export function useWallet(wanted: boolean): WalletView | null {
  const [wallet, setWallet] = useState<WalletView | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void fetchWallet().then((result) => { if (live) setWallet(typeof result === 'string' ? null : result); });
    return () => { live = false; };
  }, [wanted]);
  return wallet;
}

/** Says that the balance is low or used up; `link` leads to Plan & usage. */
export function WalletWarning({ level, link }: { level: WalletView['level']; link?: boolean }) {
  const t = useTranslations('Voice.wallet');
  if (level !== 'low' && level !== 'empty') return null;
  return (
    <div role="status" data-wallet-warning={level} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <TriangleAlert aria-hidden className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <span className="min-w-0 flex-1 basis-48">{t(level)}</span>
      {link && <Link href="/settings?tab=plan" className="inline-flex min-h-11 items-center font-medium text-primary hover:underline sm:min-h-0">{t('open')}</Link>}
    </div>
  );
}
