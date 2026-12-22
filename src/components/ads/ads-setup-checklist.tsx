'use client';

// The Ads setup checklist: every step ads need, each with its status and a
// button to where it is done. While ads cannot run at all (switched off on
// this deployment, or Meta not connected) it is the whole page and cannot be
// hidden. Once ads report, it sits above the tabs for admins until every step
// is done, and an admin can hide it for this browser.

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  Check, CreditCard, Flag, Link2, type LucideIcon, MessageCircle, PencilLine, Power, ShieldCheck, X,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

import { AppIcon } from '@/components/ai/kit/app-icon';
import type { TileTone } from '@/components/settings/settings-sections';
import { Button } from '@/components/ui/button';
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

const STEP_TILES: Record<SetupStepKey, { icon: LucideIcon; tone: TileTone }> = {
  enable: { icon: Power, tone: 'gray' },
  whatsapp: { icon: MessageCircle, tone: 'green' },
  connect: { icon: Link2, tone: 'blue' },
  adAccount: { icon: CreditCard, tone: 'orange' },
  page: { icon: Flag, tone: 'indigo' },
  manage: { icon: PencilLine, tone: 'purple' },
  permissions: { icon: ShieldCheck, tone: 'teal' },
};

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
  // Only the first step an admin can act on gets the blue button.
  const next = canFix ? steps.find((s) => !s.done && !s.blocked && s.href) : undefined;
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
      <div className="mx-4 mt-3 h-1 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${(done / steps.length) * 100}%` }} />
      </div>
      <ol className="mt-3">
        {steps.map((s) => {
          const status = s.done ? 'done' : s.blocked ? 'blocked' : 'todo';
          return (
            <li key={s.key} data-testid={`ads-setup-${s.key}`} data-status={status}
              className="relative flex min-h-14 min-w-0 items-center gap-3 px-4 py-2.5 before:absolute before:start-17 before:end-0 before:top-0 before:h-px before:bg-separator">
              <AppIcon icon={STEP_TILES[s.key].icon} tone={STEP_TILES[s.key].tone} className="size-10 rounded-[11px] [&_svg]:size-5" />
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1.5">
                <div className="min-w-0 flex-1 basis-48">
                  <p className={cn('text-[15px] font-semibold wrap-break-word', s.done || s.blocked ? 'text-muted-foreground' : 'text-foreground')}>
                    {t(`steps.${s.key}.title`)}
                  </p>
                  {!s.done && <p className="text-[13px] wrap-break-word text-muted-foreground">{hint(s.key)}</p>}
                </div>
                {s.done ? (
                  <span className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
                    {t('done')}
                    <span aria-hidden className="grid size-5 place-items-center rounded-full text-white" style={{ background: 'var(--tile-green)' }}>
                      <Check className="size-3.5" strokeWidth={3} />
                    </span>
                  </span>
                ) : s.blocked ? (
                  <span className="text-xs text-muted-foreground">{t('blocked')}</span>
                ) : (
                  <span className="flex items-center">
                    <span className="sr-only">{t('todo')}</span>
                    {canFix && s.href ? (
                      <Button size="sm" variant={s === next ? 'default' : 'outline'} render={<Link href={s.href} />} nativeButton={false}>
                        {t(`steps.${s.key}.action`)}
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground">{s.href ? t('askAdmin') : t('waiting')}</span>
                    )}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {footer && <div className="border-t border-separator px-4 py-3">{footer}</div>}
    </section>
  );
}
