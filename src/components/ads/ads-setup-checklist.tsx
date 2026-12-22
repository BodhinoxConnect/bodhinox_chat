'use client';

// The Ads setup checklist: every step ads need, each with its status and a
// button to where it is done. While ads cannot run at all (switched off on
// this deployment, or Meta not connected) it is the whole page and cannot be
// hidden. Once ads report, it sits above the tabs for admins until every step
// is done, and an admin can hide it for this browser.

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Check, Circle, Lock, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InfoHint } from '@/components/ui/info-hint';
import { channelSettingsPath } from '@/lib/channels/routes';
import { cn } from '@/lib/utils';

export type SetupStepKey = 'enable' | 'whatsapp' | 'connect' | 'adAccount' | 'page' | 'manage' | 'permissions';

export interface SetupStep {
  key: SetupStepKey;
  done: boolean;
  /** An earlier step must be done first, so there is nothing to do here yet. */
  blocked: boolean;
  /** Where an admin does it; null when it is not something they can change in Bodhinox. */
  href: string | null;
}

export interface SetupInput {
  /** Meta ads are switched on and configured on this deployment (GET /api/meta-ads/status). */
  enabled: boolean;
  /** Connected (not removed) WhatsApp numbers: click-to-WhatsApp chats arrive on them. */
  whatsappNumbers: number;
  connected: boolean;
  adAccounts: number;
  pageId: string | null;
  manageEnabled: boolean;
  missingScopes: string[];
}

/** The setup steps from what the Ads page already knows. Pure, so it is tested on its own. */
export function setupSteps(input: SetupInput): SetupStep[] {
  const ads = '/settings?tab=ads';
  return [
    { key: 'enable', done: input.enabled, blocked: false, href: null },
    { key: 'whatsapp', done: input.whatsappNumbers > 0, blocked: false, href: channelSettingsPath('whatsapp') },
    { key: 'connect', done: input.connected, blocked: !input.enabled, href: ads },
    { key: 'adAccount', done: input.connected && input.adAccounts > 0, blocked: !input.connected, href: ads },
    { key: 'page', done: input.connected && !!input.pageId, blocked: !input.connected, href: ads },
    { key: 'manage', done: input.manageEnabled, blocked: !input.enabled, href: null },
    {
      key: 'permissions',
      done: input.connected && input.manageEnabled && input.missingScopes.length === 0,
      blocked: !input.connected || !input.manageEnabled,
      href: ads,
    },
  ];
}

const HIDE_KEY = 'bodhinox.ads.setup.hidden';

export interface AdsSetupChecklistProps {
  steps: SetupStep[];
  /** Admins get the buttons; everyone else is told to ask one. */
  canFix: boolean;
  /** Banner mode: an admin may hide it. The full-page checklist (ads not usable yet) cannot be hidden. */
  dismissible?: boolean;
  /** Why ads are off on this deployment, for the first step's hint. */
  disabledReason?: 'flag_off' | 'not_configured';
  footer?: ReactNode;
}

export function AdsSetupChecklist({ steps, canFix, dismissible = true, disabledReason, footer }: AdsSetupChecklistProps) {
  const t = useTranslations('Ads.setup');
  const [hidden, setHidden] = useState(() => {
    if (!dismissible) return false;
    try { return typeof window !== 'undefined' && window.localStorage.getItem(HIDE_KEY) === '1'; } catch { return false; }
  });
  const done = steps.filter((s) => s.done).length;
  if (dismissible && (hidden || done === steps.length)) return null;
  const hide = () => {
    setHidden(true);
    try { window.localStorage.setItem(HIDE_KEY, '1'); } catch { /* storage blocked: hidden for this view only */ }
  };
  const hint = (key: SetupStepKey) => (key === 'enable' && disabledReason ? t(`steps.enable.${disabledReason}`) : t(`steps.${key}.hint`));

  return (
    <section data-support-area="ads.setup" className="rounded-group border border-separator bg-grouped-surface" aria-labelledby="ads-setup-title" data-testid="ads-setup">
      <div className="flex items-start justify-between gap-3 px-4 pt-4">
        <div className="min-w-0">
          <h2 id="ads-setup-title" className="text-sm font-semibold text-foreground">{t(done === steps.length ? 'allDone' : 'title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('progress', { done, total: steps.length })}</p>
        </div>
        {dismissible && (
          <button type="button" onClick={hide} aria-label={t('hide')}
            className="rounded-md p-1 text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <X className="size-4" />
          </button>
        )}
      </div>
      <div className="mx-4 mt-3 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${(done / steps.length) * 100}%` }} />
      </div>
      <ol className="mt-3">
        {steps.map((s) => {
          const status = s.done ? 'done' : s.blocked ? 'blocked' : 'todo';
          return (
            <li key={s.key} data-testid={`ads-setup-${s.key}`} data-status={status}
              className="relative flex min-h-12 items-center gap-3 px-4 py-2.5 before:absolute before:top-0 before:right-0 before:left-11 before:h-px before:bg-separator">
              {s.done
                ? <Check className="size-4 shrink-0 text-primary" aria-label={t('done')} />
                : s.blocked
                  ? <Lock className="size-4 shrink-0 text-muted-foreground/70" aria-label={t('blocked')} />
                  : <Circle className="size-4 shrink-0 text-muted-foreground" aria-label={t('todo')} />}
              <span className="flex min-w-0 flex-1 items-center gap-0.5">
                <span className={cn('text-sm font-medium', s.done || s.blocked ? 'text-muted-foreground' : 'text-foreground')}>
                  {t(`steps.${s.key}.title`)}
                </span>
                {!s.done && <InfoHint text={hint(s.key)} />}
              </span>
              {!s.done && !s.blocked && (canFix && s.href ? (
                <Button size="sm" variant="outline" render={<Link href={s.href} />} nativeButton={false}>
                  {t(`steps.${s.key}.action`)}
                </Button>
              ) : (
                <span className="shrink-0 text-xs text-muted-foreground">{s.href ? t('askAdmin') : t('waiting')}</span>
              ))}
            </li>
          );
        })}
      </ol>
      {footer && <div className="border-t border-separator px-4 py-3">{footer}</div>}
    </section>
  );
}
