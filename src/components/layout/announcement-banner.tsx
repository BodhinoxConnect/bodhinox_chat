'use client';

// Announcements from Bodhinox (platform console → Announcements) for this workspace's plan, above
// every page in the app shell. Plain text only: title and body are rendered as text (never HTML or
// markdown), the optional link is https and opens in a new tab without referrer or opener. A member
// can hide a dismissible one; that dismissal (per member and workspace) is all that is recorded.
// v1.4-n: while the status page is served in the app, the worst open incident is shown first, with a link to /status; it
// cannot be dismissed and is looked up again when the tab comes back, at most every five minutes.

import { useEffect, useState } from 'react';
import { ExternalLink, Megaphone, TriangleAlert, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import type { WorkspaceAnnouncement } from '@/lib/announcements/workspace';
import type { BannerIncident } from '@/lib/status/public';

const INCIDENT_REFRESH_MS = 5 * 60_000;

const safeLink = (link: string | null) => (link && /^https:\/\//.test(link) ? link : null);

export function AnnouncementBanner() {
  const t = useTranslations('AnnouncementBanner');
  const [items, setItems] = useState<WorkspaceAnnouncement[]>([]);
  const [incident, setIncident] = useState<BannerIncident | null>(null);

  useEffect(() => {
    let live = true;
    let loadedAt = 0;
    // The answer names an incident (or null) only while the status page is on; without it nothing is ever asked again.
    let watching = false;
    const load = () => {
      loadedAt = Date.now();
      authFetch('/api/announcements', { cache: 'no-store' })
        .then((r) => (r.ok ? (r.json() as Promise<{ announcements?: WorkspaceAnnouncement[]; incident?: BannerIncident | null }>) : null))
        .then((body) => {
          if (!live || !body) return;
          if (Array.isArray(body.announcements)) setItems(body.announcements);
          if (body.incident === undefined) return;
          setIncident(body.incident);
          if (!watching) document.addEventListener('visibilitychange', onVisible);
          watching = true;
        })
        .catch(() => undefined);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - loadedAt >= INCIDENT_REFRESH_MS) load();
    };
    load();
    return () => { live = false; document.removeEventListener('visibilitychange', onVisible); };
  }, []);

  const dismiss = (id: string) => {
    // Hidden at once; a failed save shows it again on the next visit, nothing else.
    setItems((list) => list.filter((item) => item.id !== id));
    void authFetch(`/api/announcements/${encodeURIComponent(id)}/dismiss`, { method: 'POST' }).catch(() => undefined);
  };

  if (!items.length && !incident) return null;
  return (
    <div className="mb-4 flex flex-col gap-2">
      {incident && (
        <section role="status" data-testid="incident-banner"
          className="text-foreground flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-medium break-words">{t(`incident.${incident.impact}`)}: {incident.title}</p>
            <a href="/status" target="_blank" rel="noopener"
              className="text-primary mt-1 inline-flex min-h-11 items-center gap-1 font-medium underline-offset-4 hover:underline sm:min-h-0">
              {t('incident.link')}
              <ExternalLink className="size-3.5" aria-hidden />
              <span className="sr-only">{t('newTab')}</span>
            </a>
          </div>
        </section>
      )}
      {items.map((item) => {
        const link = safeLink(item.link);
        return (
          <section key={item.id} aria-label={t('label')} data-testid="announcement-banner"
            className="border-border bg-card text-foreground flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm shadow-[0_1px_2px_rgb(0_0_0/0.04)]">
            <Megaphone className="text-primary mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-medium break-words">{item.title}</p>
              {item.body && <p className="text-muted-foreground mt-0.5 break-words whitespace-pre-line">{item.body}</p>}
              {link && (
                <a href={link} target="_blank" rel="noopener noreferrer"
                  className="text-primary mt-1 inline-flex min-h-11 items-center gap-1 font-medium underline-offset-4 hover:underline sm:min-h-0">
                  {t('learnMore')}
                  <ExternalLink className="size-3.5" aria-hidden />
                  <span className="sr-only">{t('newTab')}</span>
                </a>
              )}
            </div>
            {item.dismissible && (
              <Button type="button" variant="ghost" size="icon" className="-my-1 -me-1 size-11 shrink-0 sm:size-8"
                aria-label={t('dismiss')} onClick={() => dismiss(item.id)}>
                <X className="size-4" aria-hidden />
              </Button>
            )}
          </section>
        );
      })}
    </div>
  );
}
