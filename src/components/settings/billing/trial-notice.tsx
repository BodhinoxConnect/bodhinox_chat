'use client';

// The no-card trial a new workspace starts on (provider-less row with trial_ends_at): days left,
// then that it ended, then that sending is paused. Shown to owners and admins who manage billing,
// in the app shell (TrialBanner) and on the subscription card (trialText). While adding a payment
// method would still extend the trial (overview.trialExtension), both say so and link to the plans.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { authFetch } from '@/lib/auth/client';
import { inStoreApp } from '@/lib/pwa/store-app';
import type { BillingOverview, SubscriptionView } from './types';

const DAY_MS = 86_400_000;
const PLAN_LINK = '/settings?tab=plan';

export type TrialState = { kind: 'left'; days: number } | { kind: 'ended' } | { kind: 'paused' };

/** The app-trial state of a subscription, or null when it is not a no-card trial. */
export function trialState(s: Pick<SubscriptionView, 'status' | 'trialEndsAt' | 'managed'> | null, now: number = Date.now()): TrialState | null {
  if (!s || s.managed || !s.trialEndsAt) return null;
  if (s.status === 'suspended') return { kind: 'paused' };
  if (s.status === 'grace') return { kind: 'ended' };
  if (s.status !== 'trialing') return null;
  const left = new Date(s.trialEndsAt).getTime() - now;
  return left > 0 ? { kind: 'left', days: Math.ceil(left / DAY_MS) } : { kind: 'ended' };
}

export function useTrialText() {
  const t = useTranslations('Billing.trial');
  return (state: TrialState, plan: string, extension: BillingOverview['trialExtension'] = null) => {
    const text = state.kind === 'left' ? t('daysLeft', { plan, days: state.days }) : t(state.kind, { plan });
    // The Android app cannot ask for a payment method; this text is only rendered after a request, never on the server.
    return extension && !inStoreApp() ? `${text} ${t('extend', { days: extension.days })}` : text;
  };
}

/** One quiet line under the header for owners and admins while the workspace is on (or just ended) a no-card trial. */
export function TrialBanner() {
  const t = useTranslations('Billing.trial');
  const text = useTrialText();
  const [view, setView] = useState<{ state: TrialState; plan: string; extension: BillingOverview['trialExtension'] } | null>(null);

  useEffect(() => {
    let live = true;
    authFetch('/api/billing/subscription', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<BillingOverview>) : null))
      .then((body) => {
        const state = body?.can_manage ? trialState(body.subscription) : null;
        if (live) setView(state && body?.subscription ? { state, plan: body.subscription.planName, extension: body.trialExtension ?? null } : null);
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  if (!view) return null;
  return (
    <p role="status" data-testid="trial-banner" className="border-border bg-muted text-foreground mb-4 flex flex-wrap items-center gap-x-2 rounded-lg border px-3 py-2 text-sm">
      <span>{text(view.state, view.plan, view.extension)}</span>
      <Link href={PLAN_LINK} className="text-primary font-medium underline-offset-4 hover:underline">{t(view.extension ? 'addPaymentMethod' : 'choose')}</Link>
    </p>
  );
}
