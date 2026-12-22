'use client';

import './pwa.css';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { baseLocale } from '@/lib/i18n/locales';
import { syncPwaWorker } from '@/lib/notifications/push-client';
import { dismissBanner, PROMPT_CAPTURE_SCRIPT, promptInstall, useBannerDismissed, useInstallState, watchInstall, type InstallState } from './install-state';
import { IosInstallSheet } from './ios-install-sheet';

/** The slim install offer on phones, over the inbox list; desktop has the Settings row and the browser's own icon. */
export function InstallBanner({ state, dismissed, onInstall, onDismiss }: {
  state: InstallState;
  dismissed: boolean;
  onInstall: () => void;
  onDismiss: () => void;
}) {
  const t = useTranslations('Pwa');
  if (dismissed || (state !== 'promptable' && state !== 'ios')) return null;
  return (
    <section
      data-pwa-banner
      aria-label={t('installTitle')}
      className="border-border bg-card fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 flex items-center gap-2 rounded-2xl border py-2 pe-2 ps-4 shadow-lg lg:hidden"
    >
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{t('installTitle')}</p>
        <p className="text-muted-foreground text-xs">{t('installBody')}</p>
      </div>
      <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>{t('notNow')}</Button>
      <Button type="button" size="sm" onClick={onInstall}>{t('installAction')}</Button>
    </section>
  );
}

/**
 * Installable web app for signed-in pages (v1.1-j). On: registers the service worker with its offline
 * page and offers to install. Off: shows nothing and only takes the offline page away from a worker
 * that was registered while the switch was on.
 */
export function PwaClient({ enabled }: { enabled: boolean }) {
  const t = useTranslations('Pwa');
  const tr = useTranslations('SettingsRedesign.notifications');
  const lang = baseLocale(useLocale());
  const state = useInstallState();
  const dismissed = useBannerDismissed();
  // Only over the chat list: on other phone screens it would cover the last row or a save button.
  const onInbox = usePathname()?.endsWith('/inbox') ?? false;
  const [stepsOpen, setStepsOpen] = useState(false);

  const pushTitle = tr('pushTitle');
  const pushBody = tr('pushBody');
  const title = t('offlineTitle');
  const body = t('offlineBody');
  const retry = t('offlineRetry');
  const installedText = t('installed');

  useEffect(() => {
    void syncPwaWorker(enabled, { title: pushTitle, body: pushBody }, { title, body, retry, lang });
  }, [enabled, pushTitle, pushBody, title, body, retry, lang]);

  useEffect(() => {
    if (!enabled) return;
    return watchInstall(window, () => toast.success(installedText));
  }, [enabled, installedText]);

  if (!enabled) return null;
  return (
    <>
      {/* Runs from the server's HTML only; text/plain in the browser is the Next.js way to render it without
          React's script warning (docs: preventing-flash-before-hydration). */}
      <script
        type={typeof window === 'undefined' ? 'text/javascript' : 'text/plain'}
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: PROMPT_CAPTURE_SCRIPT }}
      />
      <div data-pwa hidden />
      {onInbox && <InstallBanner
        state={state}
        dismissed={dismissed}
        onInstall={() => (state === 'ios' ? setStepsOpen(true) : void promptInstall())}
        onDismiss={dismissBanner}
      />}
      {state === 'ios' && <IosInstallSheet open={stepsOpen} onOpenChange={setStepsOpen} />}
    </>
  );
}
