'use client';

// Home's setup checklist (Phase 14, per channel since the UI overhaul). Every
// step is read from state the workspace already has (no new table). Each
// enabled channel has its own tab and steps:
//   WhatsApp:  a connected number, a contact, a message template
//   Instagram: a connected account, a received Instagram message (proof that
//              "Allow access to messages" is on), a comment-reply rule (admins)
//   shared:    a flow or automation, and a second member or pending invitation
// Each step opens the real setup screen; the next open one is spelled out with
// its button. Dismissal is per user and
// workspace in this browser (localStorage, the store the app already uses for
// per-user display preferences).
//
// Stage 5 (5F): once the Instagram steps are done, the Instagram tab shows
// "Next moves" (conversation starters, menu, default reply, a ref link, AI
// comment replies, lead capture), each ticked from real state read by
// GET /api/instagram/home, until all are done or they are dismissed (their own
// dismissal, so an earlier dismissal of the setup steps does not hide them).
// Under either, "Start from a template" offers three starters for the tab's
// channel.

import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import {
  AtSign,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FileText,
  MessageCircle,
  MessageSquare,
  MessagesSquare,
  UserPlus,
  Users,
  Workflow,
  X,
  type LucideIcon,
} from 'lucide-react';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { SetupGuideButton } from '@/components/dashboard/setup-guide';
import { TemplateCarousel } from '@/components/dashboard/template-carousel';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { Button, buttonVariants } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useAuth } from '@/hooks/use-auth';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';
import { CHANNELS } from '@/lib/channels/capabilities';
import { channelPath, channelSettingsPath } from '@/lib/channels/routes';
import { createClient } from '@/lib/data/client';
import type { InstagramAccountView } from '@/lib/instagram/connection';
import type { InstagramHomeSummary } from '@/lib/instagram/home-summary';
import { cn } from '@/lib/utils';
import type { Channel } from '@/types';

export type OnboardingStep =
  | 'whatsapp'
  | 'contacts'
  | 'templates'
  | 'instagramConnect'
  | 'instagramAllowMessages'
  | 'instagramCommentAutomation'
  | 'automation'
  | 'team';

const STEPS_BY_CHANNEL: Record<Channel, readonly OnboardingStep[]> = {
  whatsapp: ['whatsapp', 'contacts', 'templates'],
  instagram: ['instagramConnect', 'instagramAllowMessages', 'instagramCommentAutomation'],
};
const SHARED_STEPS: readonly OnboardingStep[] = ['automation', 'team'];
const ONBOARDING_ENABLED_FALLBACK: readonly Channel[] = ['whatsapp'];

/**
 * The steps for a workspace's enabled channels: WhatsApp's, then Instagram's,
 * then the shared ones. None enabled counts as WhatsApp. The comment-automation
 * step is for admins only: comment rules are admin-only on the server, so a
 * member could neither complete it nor see it done.
 */
export function onboardingSteps(enabled: readonly Channel[], admin = true): OnboardingStep[] {
  const channels = CHANNELS.filter((channel) => enabled.includes(channel));
  return [...(channels.length ? channels : ['whatsapp' as const]).flatMap((c) => STEPS_BY_CHANNEL[c]), ...SHARED_STEPS]
    .filter((step) => admin || step !== 'instagramCommentAutomation');
}

/** A WhatsApp workspace's steps (the checklist before Stage 1). */
export const ONBOARDING_STEPS: readonly OnboardingStep[] = onboardingSteps(['whatsapp']);

/** Each step's message key under Dashboard.onboarding. */
const LABEL: Record<OnboardingStep, string> = {
  whatsapp: 'steps.whatsapp',
  contacts: 'steps.contacts',
  templates: 'steps.templates',
  instagramConnect: 'instagram.connect',
  instagramAllowMessages: 'instagram.allowMessages',
  instagramCommentAutomation: 'instagram.firstCommentAutomation',
  automation: 'steps.automation',
  team: 'steps.team',
};

export const STEP_HREF: Record<OnboardingStep, string> = {
  whatsapp: channelSettingsPath('whatsapp'),
  contacts: '/contacts',
  templates: channelPath('whatsapp', 'templates'),
  instagramConnect: channelSettingsPath('instagram'),
  instagramAllowMessages: channelSettingsPath('instagram'),
  instagramCommentAutomation: channelPath('instagram', 'comments'),
  automation: '/automation',
  team: '/settings?tab=members',
};

export const dismissKey = (accountId: string, userId: string) => `bodhinox:onboarding-dismissed:${accountId}:${userId}`;
export const nextMovesDismissKey = (accountId: string, userId: string) => `bodhinox:next-moves-dismissed:${accountId}:${userId}`;

/** The Instagram setup steps whose completion opens the next moves. */
export const INSTAGRAM_SETUP_STEPS: readonly OnboardingStep[] = STEPS_BY_CHANNEL.instagram;

type NextMoves = InstagramHomeSummary['nextMoves'];

/**
 * Whether to show the next moves: the workspace has the Instagram steps, every
 * one it has is done, and at least one move is still open.
 */
export function showNextMoves(steps: readonly OnboardingStep[], done: ReadonlySet<OnboardingStep>, moves: NextMoves | null): boolean {
  const instagram = steps.filter((step) => INSTAGRAM_SETUP_STEPS.includes(step));
  return instagram.length > 0 && instagram.every((step) => done.has(step)) && !!moves && moves.some((move) => !move.done);
}

async function loadNextMoves(): Promise<NextMoves | null> {
  try {
    const res = await authFetch('/api/instagram/home', { cache: 'no-store' });
    if (!res.ok) return null;
    const json = (await res.json()) as { summary?: InstagramHomeSummary };
    return Array.isArray(json.summary?.nextMoves) ? json.summary.nextMoves : null;
  } catch {
    return null;
  }
}

/** The next-moves checklist (the dashboard card and the Instagram home page). */
export function NextMovesList({ moves, className }: { moves: NextMoves; className?: string }) {
  const t = useTranslations('Dashboard.nextMoves');
  return (
    <ul className={cn('space-y-2', className)}>
      {moves.map((move) => (
        <li key={move.key} className="flex items-center gap-2 text-sm" data-next-move={move.key}>
          {move.done ? <CheckCircle2 className="size-4 text-emerald-500" aria-hidden /> : <Circle className="size-4 text-muted-foreground" aria-hidden />}
          {move.done ? (
            <span className="text-muted-foreground line-through">{t(move.key)}</span>
          ) : (
            <Link href={move.href} className="text-foreground hover:text-primary hover:underline">{t(move.key)}</Link>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The team step's count: members plus open invitations (an invitation means someone was invited). */
export function teamCount(members: number | null, invitations: number | null): number | null {
  if (members === null && invitations === null) return null;
  return (members ?? 0) + (invitations ?? 0);
}

/** Steps done, from counts (null = unknown, treated as not done), in the order of `steps`. */
export function completedSteps(state: Partial<Record<OnboardingStep, number | null>>,
  steps: readonly OnboardingStep[] = ONBOARDING_STEPS): Set<OnboardingStep> {
  return new Set(steps.filter((step) => (state[step] ?? 0) > (step === 'team' ? 1 : 0)));
}

function readDismissed(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/** Comment-reply rules on the workspace's live Instagram accounts that have the comments permission (admins only). */
async function countCommentRules(): Promise<number | null> {
  try {
    const res = await authFetch('/api/instagram/status', { cache: 'no-store' });
    const status = (res.ok ? await res.json() : null) as { enabled?: boolean; accounts?: InstagramAccountView[] } | null;
    if (!status?.enabled || !Array.isArray(status.accounts)) return null;
    const ready = status.accounts.filter((a) => a.status !== 'disconnected' && a.missingScopes.comments.length === 0);
    let total = 0;
    for (const account of ready) {
      const rules = await authFetch(`/api/instagram/accounts/${encodeURIComponent(account.id)}/comment-rules`, { cache: 'no-store' });
      if (!rules.ok) return null;
      const body = (await rules.json()) as { rules?: unknown[] };
      total += Array.isArray(body.rules) ? body.rules.length : 0;
      if (total > 0) break;
    }
    return total;
  } catch {
    return null;
  }
}

/** A channel's own checklist: its steps, then the shared ones. */
export function channelSteps(channel: Channel, admin = true): OnboardingStep[] {
  return onboardingSteps([channel], admin);
}

/** What Home knows about setup, from useOnboardingProgress. */
export interface OnboardingProgress {
  /** Enabled channels in nav order (WhatsApp while the channel state is unknown). */
  channels: Channel[];
  /** Admins also get the comment-automation step. */
  admin: boolean;
  /** Steps done; null while loading. */
  done: ReadonlySet<OnboardingStep> | null;
  moves: NextMoves | null;
  setupDismissed: boolean;
  movesDismissed: boolean;
  dismissSetup: () => void;
  dismissMoves: () => void;
}

/** A channel still has setup to show: loaded, not dismissed and a step open. */
export function channelSetupOpen(progress: Pick<OnboardingProgress, 'done' | 'admin' | 'setupDismissed'>, channel: Channel): boolean {
  const { done } = progress;
  return !!done && !progress.setupDismissed && channelSteps(channel, progress.admin).some((step) => !done.has(step));
}

/** Any enabled channel is not set up yet (its next step is then Home's one filled button). */
export function setupOpen(progress: Pick<OnboardingProgress, 'channels' | 'done' | 'admin' | 'setupDismissed'>): boolean {
  return progress.channels.some((channel) => channelSetupOpen(progress, channel));
}

/** The tab Home opens on: the first channel still being set up, else the first channel. */
export function defaultChannel(progress: Pick<OnboardingProgress, 'channels' | 'done' | 'admin' | 'setupDismissed'>): Channel {
  return progress.channels.find((channel) => channelSetupOpen(progress, channel)) ?? progress.channels[0] ?? 'whatsapp';
}

/** A channel's next moves to show (Instagram's, once its setup is done and a move is open). */
export function channelMoves(progress: Pick<OnboardingProgress, 'done' | 'admin' | 'moves' | 'movesDismissed'>, channel: Channel): NextMoves | null {
  if (channel !== 'instagram' || progress.movesDismissed || !progress.done) return null;
  return showNextMoves(channelSteps('instagram', progress.admin), progress.done, progress.moves) ? progress.moves : null;
}

type Loaded = {
  key: string;
  done: Set<OnboardingStep>;
  moves: NextMoves | null;
  setupDismissed: boolean;
  movesDismissed: boolean;
};

/**
 * Setup progress for the current workspace and user: every step read from
 * state the workspace already has, the Instagram next moves, and both
 * dismissals. Nothing is counted when both cards were dismissed.
 */
export function useOnboardingProgress(): OnboardingProgress {
  const { user, accountId } = useAuth();
  const canEdit = useCan('edit-settings');
  // v3.2-a: a custom role cannot read every step's state, so it gets Home without the setup card.
  const { limited } = useAreaAccess();
  const channelState = useWorkspaceChannels();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  // The steps wait for the channel state; if it cannot load, the WhatsApp steps (as before Stage 1).
  const enabled = channelState.data?.enabled ?? (channelState.error ? ONBOARDING_ENABLED_FALLBACK : null);
  const stepsKey = enabled ? onboardingSteps(enabled, canEdit).join(',') : null;
  const instagramConnected = !!channelState.data && channelState.data.channels.instagram.connection !== 'none';
  const key = user?.id && accountId && stepsKey ? `${accountId}:${user.id}:${stepsKey}` : null;

  useEffect(() => {
    if (!user?.id || !accountId || !stepsKey || !key) return;
    const steps = stepsKey.split(',') as OnboardingStep[];
    // Read after mount (never during render) so server and client markup match.
    const setupDismissed = limited || readDismissed(dismissKey(accountId, user.id));
    const wantsMoves = !limited && steps.some((step) => INSTAGRAM_SETUP_STEPS.includes(step)) && !readDismissed(nextMovesDismissKey(accountId, user.id));
    const counting = !setupDismissed || wantsMoves;
    const needs = (step: OnboardingStep) => counting && steps.includes(step);
    let live = true;
    const db = createClient();
    const count = (table: string, where?: [column: string, value: string]) => {
      const query = db.from(table).select('id', { count: 'exact', head: true }).eq('account_id', accountId);
      return (where ? query.eq(where[0], where[1]) : query)
        .then((r) => (r.error ? null : (r.count ?? 0)), () => null);
    };
    const skip = Promise.resolve(null);
    (async () => {
      const [whatsapp, contacts, templates, instagramMessages, commentRules, flows, automations, members, invitations, nextMoves] = await Promise.all([
        needs('whatsapp') ? count('whatsapp_config') : skip,
        needs('contacts') ? count('contacts') : skip,
        needs('templates') ? count('message_templates') : skip,
        // A received Instagram message shows "Allow access to messages" is on.
        needs('instagramAllowMessages') ? count('conversations', ['channel', 'instagram']) : skip,
        // Comment rules are admin-only on the server (members do not get this step).
        needs('instagramCommentAutomation') && canEdit && instagramConnected ? countCommentRules() : skip,
        counting ? count('flows') : skip,
        counting ? count('automations') : skip,
        counting
          ? authFetch('/api/account/members', { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .then((b: { members?: unknown[] } | null) => (Array.isArray(b?.members) ? b.members.length : null))
            .catch(() => null)
          : skip,
        // Open invitations (admins and owners only; a 403 for others counts as none).
        counting
          ? authFetch('/api/account/invitations', { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .then((b: { invitations?: unknown[] } | null) => (Array.isArray(b?.invitations) ? b.invitations.length : null))
            .catch(() => null)
          : skip,
        wantsMoves ? loadNextMoves() : Promise.resolve(null),
      ]);
      if (!live) return;
      setLoaded({
        key,
        setupDismissed,
        movesDismissed: !wantsMoves,
        moves: nextMoves,
        done: completedSteps({
          whatsapp,
          contacts,
          templates,
          instagramConnect: instagramConnected ? 1 : 0,
          instagramAllowMessages: instagramMessages,
          instagramCommentAutomation: commentRules,
          automation: (flows ?? 0) + (automations ?? 0),
          team: teamCount(members, invitations),
        }, steps),
      });
    })();
    return () => {
      live = false;
    };
  }, [user?.id, accountId, stepsKey, key, canEdit, instagramConnected, limited]);

  const current = loaded && loaded.key === key ? loaded : null;
  const remember = (storageKey: string | null, patch: Partial<Loaded>) => {
    try {
      if (storageKey) window.localStorage.setItem(storageKey, '1');
    } catch {
      // Storage unavailable: hide for this visit only.
    }
    setLoaded((prev) => (prev ? { ...prev, ...patch } : prev));
  };
  return {
    channels: enabled ? CHANNELS.filter((channel) => enabled.includes(channel)) : [],
    admin: canEdit,
    done: current?.done ?? null,
    moves: current?.moves ?? null,
    setupDismissed: current?.setupDismissed ?? false,
    movesDismissed: current?.movesDismissed ?? true,
    dismissSetup: () => remember(accountId && user?.id ? dismissKey(accountId, user.id) : null, { setupDismissed: true }),
    dismissMoves: () => remember(accountId && user?.id ? nextMovesDismissKey(accountId, user.id) : null, { movesDismissed: true }),
  };
}

const STEP_ICON: Record<OnboardingStep, LucideIcon> = {
  whatsapp: MessageCircle,
  contacts: Users,
  templates: FileText,
  instagramConnect: AtSign,
  instagramAllowMessages: MessageSquare,
  instagramCommentAutomation: MessagesSquare,
  automation: Workflow,
  team: UserPlus,
};

const STEP_GUIDE: Record<OnboardingStep, ComponentProps<typeof SetupGuideButton>['guide']> = {
  whatsapp: 'whatsapp',
  contacts: 'contacts',
  templates: 'templates',
  instagramConnect: 'instagram',
  instagramAllowMessages: 'instagram',
  instagramCommentAutomation: 'instagram',
  automation: 'automation',
  team: 'contacts',
};

/** The next step, spelled out: what it needs, why, its button and its guide. */
function OpenStep({ step }: { step: OnboardingStep }) {
  const t = useTranslations('Dashboard.onboarding');
  const Icon = STEP_ICON[step];
  return (
    <div className="px-4 pt-4 pb-4">
      <div className="flex items-start gap-3 sm:gap-4">
        <span aria-hidden className="bg-primary/10 text-primary flex size-11 shrink-0 items-center justify-center rounded-xl">
          <Icon className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-foreground text-[17px] leading-snug font-semibold tracking-tight">{t(LABEL[step])}</h3>
          <p className="text-muted-foreground mt-1 text-sm">{t(`hints.${step}`)}</p>
          <p className="text-foreground mt-3 text-sm"><span className="font-semibold">{t('need')}</span> {t(`needs.${step}`)}</p>
        </div>
      </div>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <SetupGuideButton guide={STEP_GUIDE[step]} className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'max-lg:bg-secondary max-sm:flex-1')}>{t('guide')}</SetupGuideButton>
        <Link href={STEP_HREF[step]} data-onboarding-step={step} className={cn(buttonVariants({ size: 'lg' }), 'max-sm:flex-1')}>
          {t(`actions.${step}`)}
        </Link>
      </div>
    </div>
  );
}

/**
 * Home's main cards for a channel: the setup card (the next open step is spelled
 * out with its buttons, the rest are behind "All steps" and open the real setup
 * screens) or,
 * once set up, the next moves; then `children` (the quick actions); then "Start
 * from a template" (shown while the steps still load). With two channels, tabs pick whose cards show.
 */
export function HomeChecklist({ progress, canCreate, children }: { progress: OnboardingProgress; canCreate: boolean; children?: ReactNode }) {
  const t = useTranslations('Dashboard.onboarding');
  const tMoves = useTranslations('Dashboard.nextMoves');
  const tNames = useTranslations('Channels.names');
  const [picked, setPicked] = useState<Channel | null>(null);
  const { channels, done } = progress;
  if (!channels.length) return children ?? null;
  const channel = picked && channels.includes(picked) ? picked : defaultChannel(progress);
  const steps = channelSteps(channel, progress.admin);
  const setup = channelSetupOpen(progress, channel);
  const moves = setup ? null : channelMoves(progress, channel);
  if (!setup && !moves && !canCreate) return children ?? null;

  const items: readonly { done: boolean }[] = setup && done ? steps.map((step) => ({ done: done.has(step) })) : (moves ?? []);
  const complete = items.filter((item) => item.done).length;
  const tabs = channels.length > 1 && (
    <SegmentedControl
      aria-label={t('channel')}
      value={channel}
      onValueChange={(value) => setPicked(value)}
      options={channels.map((value) => ({ value, label: tNames(value) }))}
    />
  );
  const next = steps.find((step) => !done?.has(step));

  return (
    <div data-testid="home-checklist" data-channel={channel} data-support-area="home.setup-checklist" className="space-y-6">
      {(setup || moves) && (
        <section aria-labelledby="home-setup" data-slot="grouped-list-group" className={cn(GROUP_SURFACE, 'overflow-hidden')}>
          <div className="relative flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4">
            <h2 id="home-setup" className="text-headline text-foreground flex min-w-0 items-center gap-2.5 max-sm:basis-full max-sm:pe-10">
              <ChannelGlyph channel={channel} className="size-6 shrink-0" />
              {setup ? t(`titles.${channel}`) : tMoves('title')}
            </h2>
            <div className="ms-auto flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full">
              <span className="text-muted-foreground text-[13px] tabular-nums">{t('left', { count: items.length - complete })}</span>
              {tabs}
              <Button variant="ghost" size="icon-sm" onClick={setup ? progress.dismissSetup : progress.dismissMoves}
                aria-label={t('dismiss')} title={t('dismiss')} className="max-sm:absolute max-sm:end-2 max-sm:top-2">
                <X className="size-4" />
              </Button>
            </div>
          </div>
          <div role="progressbar" aria-labelledby="home-setup" aria-valuemin={0} aria-valuemax={items.length} aria-valuenow={complete}
            aria-valuetext={(setup ? t : tMoves)('progress', { done: complete, total: items.length })} className="bg-muted mx-4 h-1.5 overflow-hidden rounded-full">
            <div className="bg-primary h-full rounded-full transition-[width] duration-300" style={{ width: `${Math.round((complete / items.length) * 100)}%` }} />
          </div>
          {setup && next ? (
            <div data-testid="onboarding-checklist">
              <OpenStep step={next} />
              <details className="border-separator group/steps border-t">
                <summary className="text-foreground hover:bg-muted/60 focus-visible:ring-ring/50 flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-4 py-2 text-sm font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
                  <span>{t('allSteps')} <span className="text-muted-foreground ms-1 font-normal tabular-nums">{t('progress', { done: complete, total: items.length })}</span></span>
                  <ChevronDown aria-hidden className="text-muted-foreground size-4 shrink-0 transition-transform duration-150 group-open/steps:rotate-180" />
                </summary>
                <ol className="border-separator border-t">
                  {steps.filter((step) => step !== next).map((step) => {
                    const finished = !!done?.has(step);
                    return (
                      <li key={step} className="not-first:before:bg-separator relative not-first:before:absolute not-first:before:start-12 not-first:before:end-0 not-first:before:top-0 not-first:before:h-px">
                        <Link
                          href={STEP_HREF[step]}
                          data-onboarding-step={step}
                          data-done={finished || undefined}
                          className="hover:bg-muted/60 active:bg-muted focus-visible:ring-ring/50 flex min-h-13 items-center gap-3 px-4 py-2.5 outline-none transition-colors duration-150 focus-visible:ring-3 focus-visible:ring-inset"
                        >
                          {finished
                            ? <CheckCircle2 aria-hidden className="size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                            : <Circle aria-hidden className="text-muted-foreground/60 size-5 shrink-0" />}
                          <span className={cn('min-w-0 flex-1 text-[15px] font-medium', finished ? 'text-muted-foreground' : 'text-foreground')}>
                            {t(LABEL[step])}
                            {finished && <span className="sr-only">, {t('done')}</span>}
                          </span>
                          <ChevronRight aria-hidden className="text-muted-foreground/60 size-4 shrink-0 rtl:-scale-x-100" />
                        </Link>
                      </li>
                    );
                  })}
                </ol>
              </details>
            </div>
          ) : moves && (
            <div data-testid="next-moves" className="px-4 pt-3 pb-4">
              <NextMovesList moves={moves} className="grid gap-2 space-y-0 sm:grid-cols-2" />
            </div>
          )}
        </section>
      )}
      {children}
      {canCreate && <TemplateCarousel channel={channel} tabs={setup || moves ? null : tabs} />}
    </div>
  );
}
