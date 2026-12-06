'use client';

/**
 * Automation › Basic (/automation/basic): each enabled channel's always-on
 * replies, laid out like the Inbox (a rail of channels), one feature card each
 * (title, explanation and a sketch of it) with its state and a Set up / Edit
 * action that opens the existing editor or setting. Nothing here has an
 * endpoint of its own:
 *
 *   WhatsApp   default reply, welcome and off-hours are flows or rules with
 *              that trigger (GET /api/flows, GET /api/automations); their
 *              switch goes live through the same checks as the Automation
 *              list. Ice breakers are read from GET /api/whatsapp/ice-breakers
 *              and edited in Settings › WhatsApp. Opt-out (STOP / START) is
 *              built in and always on.
 *   Instagram  the states GET /api/instagram/home already serves; story
 *              mention reply starts from its starter template (a draft). Say
 *              hi to new followers is listed as unavailable: Instagram does
 *              not let apps message new followers.
 *
 * Any member may read the page; creating or switching needs an agent or above
 * (the APIs enforce role, CSRF and tenancy). `?channel=` opens that channel first.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  AtSign, Ban, BarChart3, Clock, Hand, KeyRound, ListTree, Loader2, MessageSquareReply, MessagesSquare, ShieldOff, UserPlus, type LucideIcon,
} from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { IceBreakersCard } from '@/components/settings/ice-breakers-card';

import { Button, buttonVariants } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { AutomationRail, type RailEntry } from '@/components/flows/flow-list';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { PanelIcon, type PanelTone } from '@/components/inbox/panel-icon';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { navChannels } from '@/components/layout/sections';
import { authFetch } from '@/lib/auth/client';
import { channelPath, channelSettingsPath } from '@/lib/channels/routes';
import { BUILT_IN_OPT_OUT } from '@/lib/contacts/consent';
import type { HomeDefault, HomeDefaultKey, InstagramHomeSummary } from '@/lib/instagram/home-summary';
import { cn } from '@/lib/utils';
import type { Channel } from '@/types';
import { automationItems, type AutomationItem, type FlowRow, type RuleRow } from './automation-items';
import { setLive } from './automation-actions';
import { BASIC_TRIGGER, basicItem, isTriggerBasic, WHATSAPP_BASICS, type TriggerBasic, type WhatsAppBasic } from './basics';

/** The starter that answers story mentions (src/lib/flows/templates.ts). */
const STORY_MENTION_TEMPLATE = 'ig_story_mention_thanks';

const WHATSAPP_ICON: Record<WhatsAppBasic, LucideIcon> = {
  defaultReply: MessageSquareReply, iceBreakers: MessagesSquare, optOut: ShieldOff, welcome: Hand, offHours: Clock,
};
const WHATSAPP_TONE: Record<WhatsAppBasic, PanelTone> = {
  defaultReply: 'blue', iceBreakers: 'violet', optOut: 'orange', welcome: 'pink', offHours: 'amber',
};
const WHATSAPP_PREVIEW: Record<WhatsAppBasic, PreviewKind> = {
  defaultReply: 'reply', iceBreakers: 'chips', optOut: 'icon', welcome: 'reply', offHours: 'icon',
};

const INSTAGRAM_ROWS: Array<{ key: HomeDefaultKey; title: string; body: string; icon: LucideIcon; tone: PanelTone; preview: PreviewKind }> = [
  { key: 'defaultReply', title: 'defaultReply', body: 'defaultReplyBody', icon: MessageSquareReply, tone: 'blue', preview: 'reply' },
  { key: 'conversationStarters', title: 'conversationStarters', body: 'conversationStartersBody', icon: MessagesSquare, tone: 'violet', preview: 'chips' },
  { key: 'storyMentions', title: 'storyMention', body: 'storyMentionBody', icon: AtSign, tone: 'pink', preview: 'icon' },
  { key: 'menu', title: 'mainMenu', body: 'mainMenuBody', icon: ListTree, tone: 'amber', preview: 'chips' },
  { key: 'keywords', title: 'keywords', body: 'keywordsBody', icon: KeyRound, tone: 'green', preview: 'reply' },
];

/** Set up / Edit / Open: the lists' 32px rounded buttons, 44px tall on touch phones. */
const ACTION = 'h-11 rounded-lg px-3 text-[13px] sm:h-8';

/** On / Off / Always on, as a small pill. */
function StatePill({ on, label }: { on: boolean; label: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold',
      on ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground')}>
      {label}
    </span>
  );
}

/** The soft tint behind each card's preview, in the card's tile colour. */
const PREVIEW_TINT: Record<PanelTone, string> = {
  blue: 'bg-sky-500/10', violet: 'bg-violet-500/10', amber: 'bg-amber-500/12', green: 'bg-emerald-500/10',
  pink: 'bg-pink-500/10', orange: 'bg-orange-500/10', slate: 'bg-muted',
};

/** What the preview sketches: a message and its reply, the tap-to-send buttons, or the basic's own symbol. */
type PreviewKind = 'reply' | 'chips' | 'icon';

/** A chat bubble drawn without words (a line stands for the text), so the sketch needs no translation. */
function Bubble({ out = false, width }: { out?: boolean; width: string }) {
  return (
    <span className={cn('flex h-7 items-center rounded-2xl px-3 shadow-sm', width,
      out ? 'self-end rounded-br-md bg-primary' : 'self-start rounded-bl-md bg-card')}>
      <span className={cn('h-1.5 w-full rounded-full', out ? 'bg-primary-foreground/45' : 'bg-foreground/15')} />
    </span>
  );
}

/** The picture at the right of a basic's card: a small sketch of what the customer sees. Decorative only. */
function BasicPreview({ kind, icon: Icon, tone }: { kind: PreviewKind; icon: LucideIcon; tone: PanelTone }) {
  return (
    <div aria-hidden className={cn('hidden h-[136px] flex-col justify-center gap-2 rounded-xl px-5 md:flex', PREVIEW_TINT[tone])}>
      {kind === 'reply' && (<><Bubble width="w-28" /><Bubble out width="w-40" /></>)}
      {kind === 'chips' && ['w-36', 'w-44', 'w-32'].map((w) => (
        <span key={w} className={cn('flex h-7 items-center justify-center self-center rounded-full bg-card shadow-sm', w)}>
          <span className="h-1.5 w-1/2 rounded-full bg-primary/40" />
        </span>
      ))}
      {kind === 'icon' && (
        <>
          <PanelIcon icon={Icon} tone={tone} className="size-11 self-start rounded-2xl bg-card shadow-sm [&_svg]:size-5" />
          <Bubble out width="w-40" />
        </>
      )}
    </div>
  );
}

/** A basic as a feature card: its tile, title and explanation with its state and action under them, and a sketch of it at the right. */
function BasicRow({ icon, tone, title, hint, preview = 'icon', muted = false, children, testId }: {
  icon: LucideIcon; tone: PanelTone; title: string; hint: string; preview?: PreviewKind; muted?: boolean; children: ReactNode; testId: string;
}) {
  return (
    <li data-basic={testId}
      className="grid gap-4 rounded-2xl border border-border/70 bg-card p-4 shadow-sm sm:p-5 md:grid-cols-[minmax(0,1fr)_minmax(200px,280px)] md:items-center">
      <div className="flex min-w-0 gap-3">
        <PanelIcon icon={icon} tone={muted ? 'slate' : tone} className="size-9 rounded-xl [&_svg]:size-[18px]" />
        <div className="min-w-0 flex-1">
          <h2 className={cn('text-[15px] font-semibold leading-snug', muted ? 'text-muted-foreground' : 'text-foreground')}>{title}</h2>
          <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{hint}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">{children}</div>
        </div>
      </div>
      <BasicPreview kind={preview} icon={icon} tone={muted ? 'slate' : tone} />
    </li>
  );
}

/** The basics' cards, one under another. */
function BasicList({ children }: { children: ReactNode }) {
  return <ul className="space-y-3">{children}</ul>;
}

export function AutomationBasics() {
  const t = useTranslations('AutomationBasics');
  const tChannel = useTranslations('Inbox.channel');
  const { data: channelData } = useWorkspaceChannels();
  const enabled = navChannels(channelData?.enabled);
  const requested = useSearchParams().get('channel');
  const [picked, setPicked] = useState<Channel | null>(null);
  // The picked channel, else the one ?channel= asks for, else the first enabled one.
  const channel = [picked, requested].find((c): c is Channel => !!c && (enabled as string[]).includes(c)) ?? enabled[0];
  const entries: RailEntry[] = enabled.map((c) => ({ key: c, label: tChannel(c), icon: c, selected: c === channel, onPick: () => setPicked(c) }));

  return (
    <div className="studio-fill flex min-h-0 min-w-0 flex-1 flex-col" data-testid="automation-basics">
      <h1 className="sr-only">{t('title')}</h1>
      <div className="flex min-h-0 flex-1">
        {enabled.length > 0 && <AutomationRail entries={entries} />}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="border-border bg-card flex min-h-12 shrink-0 items-center gap-3 border-b px-3 py-2 sm:px-4">
            {enabled.length > 1 && (
              <div role="radiogroup" aria-label={t('title')} className="inline-flex shrink-0 gap-0.5 rounded-xl bg-muted p-[3px] xl:hidden">
                {enabled.map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={c === channel} onClick={() => setPicked(c)}
                    className={cn('inline-flex h-[30px] items-center gap-2 rounded-[9px] px-3 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-primary',
                      c === channel ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                    <ChannelGlyph channel={c} />{tChannel(c)}
                  </button>
                ))}
              </div>
            )}
            <p className="hidden min-w-0 truncate text-[13px] text-muted-foreground sm:block">{t('description')}</p>
          </div>
          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto">
            {/* Full width, like the chat and automation lists (no centred column with empty sides). */}
            <div className="w-full p-3 sm:p-4">
              {channel === 'whatsapp' ? <WhatsAppBasics /> : channel === 'instagram' ? <InstagramBasics /> : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function WhatsAppBasics() {
  const t = useTranslations('AutomationBasics');
  const tList = useTranslations('AutomationList');
  const router = useRouter();
  const { accountId, canEditSettings } = useAuth();
  const canCreate = useCan('send-messages');
  const [items, setItems] = useState<AutomationItem[] | null>(null);
  const [iceBreakers, setIceBreakers] = useState<number | null>(null);
  // Ice breakers are edited right here (as ManyChat does), in the same card Settings › WhatsApp uses.
  const [iceOpen, setIceOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState<WhatsAppBasic | null>(null);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    void (async () => {
      try {
        const [flowsRes, rulesRes, iceRes] = await Promise.all([
          authFetch('/api/flows?channel=whatsapp', { cache: 'no-store' }),
          authFetch('/api/automations', { cache: 'no-store' }),
          authFetch('/api/whatsapp/ice-breakers', { cache: 'no-store' }),
        ]);
        if (!flowsRes.ok || !rulesRes.ok) throw new Error(String(flowsRes.status));
        const flows = ((await flowsRes.json()) as { flows?: FlowRow[] }).flows ?? [];
        const rules = ((await rulesRes.json()) as { automations?: RuleRow[] }).automations ?? [];
        // Ice breakers are a convenience read: without them the row still links to the setting.
        const ice = iceRes.ok ? ((await iceRes.json()) as { prompts?: string[] }).prompts ?? [] : null;
        if (!live) return;
        setItems(automationItems(flows, rules.filter((rule) => (rule.channel ?? 'whatsapp') === 'whatsapp'), []));
        setIceBreakers(ice ? ice.length : null);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [accountId, attempt]);

  const openItem = useCallback((item: AutomationItem) => {
    router.push(item.kind === 'rule' ? channelPath('whatsapp', 'automations', item.id) : channelPath('whatsapp', 'flows', item.id));
  }, [router]);

  async function toggle(key: WhatsAppBasic, item: AutomationItem, on: boolean) {
    setBusy(key);
    try {
      const result = await setLive(item, on);
      if (result.ok) {
        setItems((prev) => prev?.map((row) => (row.key === item.key ? { ...row, status: result.status } : row)) ?? prev);
        toast.success(on ? tList('liveOn', { name: item.name }) : tList('liveOff', { name: item.name }));
      } else if (result.problems > 0) {
        toast.error(tList('hasProblems', { name: item.name, count: result.problems }), {
          action: { label: tList('openToFix'), onClick: () => openItem(item) },
        });
      } else {
        toast.error(('error' in result && result.error) || tList('liveError'));
      }
    } catch {
      toast.error(tList('liveError'));
    } finally {
      setBusy(null);
    }
  }

  /** A basic with no automation yet: welcome starts from its rule template, the others as a draft flow with their trigger. */
  async function setUp(key: TriggerBasic) {
    if (key === 'welcome') {
      router.push(`${channelPath('whatsapp', 'automationNew')}?template=welcome_message`);
      return;
    }
    setBusy(key);
    try {
      const res = await authFetch('/api/flows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: t(`whatsapp.${key}`), trigger_type: BASIC_TRIGGER[key], trigger_config: { frequency: 'once_per_24h' }, channel_scope: 'whatsapp',
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { flow?: { id: string }; error?: string };
      if (!res.ok || !json.flow) throw new Error(json.error);
      router.push(channelPath('whatsapp', 'flows', json.flow.id));
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t('createFailed'));
      setBusy(null);
    }
  }

  if (failed) {
    return <InlineError message={t('loadFailed')} onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} className="py-6" />;
  }
  if (!items) return <PageLoading rows={3} />;

  const row = (key: WhatsAppBasic): ReactNode => {
    const title = t(`whatsapp.${key}`);
    const hint = key === 'optOut' ? t('whatsapp.optOutHint', { words: BUILT_IN_OPT_OUT.join(', ') }) : t(`whatsapp.${key}Hint`);
    const common = { icon: WHATSAPP_ICON[key], tone: WHATSAPP_TONE[key], preview: WHATSAPP_PREVIEW[key], title, hint, testId: `whatsapp:${key}` };
    if (key === 'optOut') {
      return <BasicRow key={key} {...common}><StatePill on label={t('alwaysOn')} /></BasicRow>;
    }
    if (key === 'iceBreakers') {
      const on = (iceBreakers ?? 0) > 0;
      return (
        <BasicRow key={key} {...common}>
          {iceBreakers !== null && <StatePill on={on} label={on ? t('on') : t('off')} />}
          <Button size="sm" variant={on ? 'secondary' : 'default'} className={ACTION} onClick={() => setIceOpen(true)}
            aria-label={`${on ? t('edit') : t('setUp')}: ${title}`}>
            {on ? t('edit') : t('setUp')}
          </Button>
        </BasicRow>
      );
    }
    if (!isTriggerBasic(key)) return null;
    const item = basicItem(items, BASIC_TRIGGER[key], 'whatsapp');
    const on = item?.status === 'active';
    return (
      <BasicRow key={key} {...common}>
        {item && (busy === key
          ? <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label={tList('working')} />
          : <Switch checked={on} disabled={!canCreate} onCheckedChange={(next) => void toggle(key, item, !!next)}
              aria-label={tList('liveLabel', { name: title })} />)}
        {item ? (
          <Button size="sm" variant="secondary" className={ACTION} onClick={() => openItem(item)} aria-label={`${t('edit')}: ${title}`}>
            {t('edit')}
          </Button>
        ) : (
          <Button size="sm" className={ACTION} disabled={!canCreate || busy !== null} onClick={() => void setUp(key)}
            aria-label={`${t('setUp')}: ${title}`}>
            {busy === key && <Loader2 className="size-4 animate-spin" />}
            {t('setUp')}
          </Button>
        )}
      </BasicRow>
    );
  };

  return (
    <>
      <BasicList>{WHATSAPP_BASICS.map(row)}</BasicList>
      <Dialog open={iceOpen} onOpenChange={(next) => {
        setIceOpen(next);
        // Closing re-reads the count, so the row's On / Off follows what was saved.
        if (!next) setAttempt((n) => n + 1);
      }}>
        <DialogContent className="slim-scroll max-h-[90vh] overflow-y-auto bg-popover text-popover-foreground sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('whatsapp.iceBreakers')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">{t('whatsapp.iceBreakersHint')}</DialogDescription>
          </DialogHeader>
          {iceOpen && <IceBreakersCard canEdit={canEditSettings} />}
          <Link href={channelSettingsPath('whatsapp')} className="text-[13px] font-medium text-primary hover:underline">
            {t('iceBreakersSettings')}
          </Link>
        </DialogContent>
      </Dialog>
    </>
  );
}

function InstagramBasics() {
  const t = useTranslations('AutomationBasics');
  const tIg = useTranslations('Instagram.basics');
  const router = useRouter();
  const { accountId } = useAuth();
  const canCreate = useCan('send-messages');
  const [defaults, setDefaults] = useState<Map<HomeDefaultKey, HomeDefault> | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    void (async () => {
      try {
        const res = await authFetch('/api/instagram/home', { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        const json = (await res.json()) as { summary: InstagramHomeSummary };
        if (live) setDefaults(new Map(json.summary.defaults.map((item) => [item.key, item])));
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [accountId, attempt]);

  async function createStoryMentionFlow() {
    setCreating(true);
    try {
      const res = await authFetch('/api/flows', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ template_slug: STORY_MENTION_TEMPLATE, channel_scope: 'instagram' }),
      });
      const json = (await res.json().catch(() => ({}))) as { flow?: { id: string }; error?: string };
      if (!res.ok || !json.flow) throw new Error(json.error);
      router.push(channelPath('instagram', 'flows', json.flow.id));
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t('createFailed'));
      setCreating(false);
    }
  }

  if (failed) {
    return <InlineError message={tIg('loadFailed')} onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} className="py-6" />;
  }
  if (!defaults) return <PageLoading rows={3} />;

  return (
    <BasicList>
      {INSTAGRAM_ROWS.map(({ key, title, body, icon, tone, preview }) => {
        const state = defaults.get(key);
        const label = tIg(title);
        const action = state?.on ? t('edit') : t('setUp');
        const createsFlow = key === 'storyMentions' && !state?.flowId;
        // Story mention reply opens its automation (an active one first), else the list of Instagram automations.
        const href = key === 'storyMentions' && state?.flowId ? channelPath('instagram', 'flows', state.flowId) : state?.href;
        return (
          <BasicRow key={key} icon={icon} tone={tone} preview={preview} title={label} hint={tIg(body)} testId={`instagram:${key}`}>
            {state && <StatePill on={state.on} label={state.on ? t('on') : t('off')} />}
            {createsFlow ? (
              <Button size="sm" className={ACTION} disabled={!canCreate || creating} onClick={() => void createStoryMentionFlow()}
                aria-label={`${t('setUp')}: ${label}`}>
                {creating && <Loader2 className="size-4 animate-spin" />}
                {t('setUp')}
              </Button>
            ) : href ? (
              <Link href={href} aria-label={`${action}: ${label}`}
                className={buttonVariants({ size: 'sm', variant: state?.on ? 'secondary' : 'default', className: ACTION })}>
                {action}
              </Link>
            ) : null}
          </BasicRow>
        );
      })}
      <BasicRow icon={BarChart3} tone="orange" title={t('instagramHome')} hint={t('instagramHomeHint')} testId="instagram:home">
        <Link href={channelPath('instagram', 'home')} aria-label={t('instagramHome')}
          className={buttonVariants({ size: 'sm', variant: 'secondary', className: ACTION })}>
          {t('open')}
        </Link>
      </BasicRow>
      <BasicRow icon={UserPlus} tone="slate" title={tIg('newFollowers')} hint={tIg('newFollowersBody')} muted testId="instagram:newFollowers">
        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold text-muted-foreground">
          <Ban className="size-3" aria-hidden />
          {tIg('unavailable')}
        </span>
      </BasicRow>
    </BasicList>
  );
}
