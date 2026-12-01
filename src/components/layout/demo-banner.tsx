'use client';

// A persistent notice in the demo workspace (platform console → Demo): nothing
// is sent from it and no channel can be connected. The session response says
// demo: true only there; everywhere else this renders nothing.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';

export function DemoBanner() {
  const t = useTranslations('DashboardShell');
  const [demo, setDemo] = useState(false);

  useEffect(() => {
    let live = true;
    authFetch('/api/auth/session', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<{ session?: { demo?: unknown } | null }>) : null))
      .then((body) => { if (live) setDemo(body?.session?.demo === true); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  if (!demo) return null;
  return (
    <p role="status" className="border-border bg-muted text-foreground mb-4 rounded-lg border px-3 py-2 text-sm">
      {t('demoNotice')}
    </p>
  );
}
