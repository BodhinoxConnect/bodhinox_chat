'use client';

/**
 * Automation › Basic (/automation/basic): each enabled channel's always-on
 * replies in an accordion, one row each with its state and a Set up / Edit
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
 * (the APIs enforce role, CSRF and tenancy). `?channel=` opens that channel only.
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

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Button, buttonVariants } from '@/components/ui/button';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InfoHint } from '@/components/ui/info-hint';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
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
import { automationItems, type AutomationItem, type FlowRow, type RuleRow } from './automation-items';
import { setLive } from './automation-actions';
import { ChannelDotMark } from './new-automation-dialog';
import { BASIC_TRIGGER, basicItem, isTriggerBasic, WHATSAPP_BASICS, type TriggerBasic, type WhatsAppBasic } from './basics';

/** The starter that answers story mentions (src/lib/flows/templates.ts). */
const STORY_MENTION_TEMPLATE = 'ig_story_mention_thanks';

const WHATSAPP_ICON: Record<WhatsAppBasic, LucideIcon> = {
  defaultReply: MessageSquareReply, iceBreakers: MessagesSquare, optOut: ShieldOff, welcome: Hand, offHours: Clock,
};

const INSTAGRAM_ROWS: Array<{ key: HomeDefaultKey; title: string; body: string; icon: LucideIcon }> = [
  { key: 'defaultReply', title: 'defaultReply', body: 'defaultReplyBody', icon: MessageSquareReply },
  { key: 'conversationStarters', title: 'conversationStarters', body: 'conversationStartersBody', icon: MessagesSquare },
  { key: 'storyMentions', title: 'storyMention', body: 'storyMentionBody', icon: AtSign },
  { key: 'menu', title: 'mainMenu', body: 'mainMenuBody', icon: ListTree },
  { key: 'keywords', title: 'keywords', body: 'keywordsBody', icon: KeyRound },
];

const ACTION = 'min-h-11 sm:min-h-7';

/** On / Off / Always on, as a small pill. */
function StatePill({ on, label }: { on: boolean; label: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold',
      on ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground')}>
      {label}
    </span>
  );
}

/** A basic's row: icon, title with its explanation behind ⓘ, then its state and action. */
function BasicRow({ icon: Icon, title, hint, muted = false, children, testId }: {
  icon: LucideIcon; title: string; hint: string; muted?: boolean; children: ReactNode; testId: string;
}) {
  return (
    <div data-basic={testId}>
      <GroupedListRow
        leading={<Icon className={cn('size-5', muted ? 'text-muted-foreground' : 'text-primary')} aria-hidden />}
        title={(
          <span className={cn('inline-flex items-center gap-0.5 font-medium', muted && 'text-muted-foreground')}>
            {title}
            <InfoHint text={hint} />
          </span>
        )}
        trailing={<span className="flex items-center gap-2">{children}</span>}
      />
    </div>
  );
}

export function AutomationBasics() {
  const t = useTranslations('AutomationBasics');
  const { data: channelData } = useWorkspaceChannels();
  const enabled = navChannels(channelData?.enabled);
  const requested = useSearchParams().get('channel');
  const open = requested === 'whatsapp' || requested === 'instagram' ? [requested] : enabled;
  const tChannel = useTranslations('Inbox.channel');

  return (
    <div className="space-y-6" data-testid="automation-basics">
      <PageHeader className="mb-0" title={t('title')} subtitle={t('description')} />
      {/* Keyed so a channel switched on later opens too. */}
      <Accordion key={enabled.join(',')} multiple defaultValue={open} className="gap-3">
        {enabled.map((channel) => (
          <AccordionItem key={channel} value={channel} className="rounded-xl border border-border bg-card px-4 not-last:border-b">
            <AccordionTrigger className="min-h-11 items-center text-[15px] font-semibold hover:no-underline">
              <span className="inline-flex items-center gap-2"><ChannelDotMark channel={channel} />{tChannel(channel)}</span>
            </AccordionTrigger>
            <AccordionContent className="pb-4 [&_a]:no-underline">
              {channel === 'whatsapp' ? <WhatsAppBasics /> : <InstagramBasics />}
            </AccordionContent>
          </AccordionItem>
        ))}
      </Accordion>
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
    const common = { icon: WHATSAPP_ICON[key], title, hint, testId: `whatsapp:${key}` };
    if (key === 'optOut') {
      return <BasicRow key={key} {...common}><StatePill on label={t('alwaysOn')} /></BasicRow>;
    }
    if (key === 'iceBreakers') {
      const on = (iceBreakers ?? 0) > 0;
      return (
        <BasicRow key={key} {...common}>
          {iceBreakers !== null && <StatePill on={on} label={on ? t('on') : t('off')} />}
          <Button size="sm" variant={on ? 'outline' : 'default'} className={ACTION} onClick={() => setIceOpen(true)}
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
          <Button size="sm" variant="outline" className={ACTION} onClick={() => openItem(item)} aria-label={`${t('edit')}: ${title}`}>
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
      <GroupedList>{WHATSAPP_BASICS.map(row)}</GroupedList>
      <Dialog open={iceOpen} onOpenChange={(next) => {
        setIceOpen(next);
        // Closing re-reads the count, so the row's On / Off follows what was saved.
        if (!next) setAttempt((n) => n + 1);
      }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto bg-popover text-popover-foreground sm:max-w-xl">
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
    <GroupedList>
      {INSTAGRAM_ROWS.map(({ key, title, body, icon }) => {
        const state = defaults.get(key);
        const label = tIg(title);
        const action = state?.on ? t('edit') : t('setUp');
        const createsFlow = key === 'storyMentions' && !state?.flowId;
        // Story mention reply opens its automation (an active one first), else the list of Instagram automations.
        const href = key === 'storyMentions' && state?.flowId ? channelPath('instagram', 'flows', state.flowId) : state?.href;
        return (
          <BasicRow key={key} icon={icon} title={label} hint={tIg(body)} testId={`instagram:${key}`}>
            {state && <StatePill on={state.on} label={state.on ? t('on') : t('off')} />}
            {createsFlow ? (
              <Button size="sm" className={ACTION} disabled={!canCreate || creating} onClick={() => void createStoryMentionFlow()}
                aria-label={`${t('setUp')}: ${label}`}>
                {creating && <Loader2 className="size-4 animate-spin" />}
                {t('setUp')}
              </Button>
            ) : href ? (
              <Link href={href} aria-label={`${action}: ${label}`}
                className={buttonVariants({ size: 'sm', variant: state?.on ? 'outline' : 'default', className: ACTION })}>
                {action}
              </Link>
            ) : null}
          </BasicRow>
        );
      })}
      <BasicRow icon={BarChart3} title={t('instagramHome')} hint={t('instagramHomeHint')} testId="instagram:home">
        <Link href={channelPath('instagram', 'home')} aria-label={t('instagramHome')}
          className={buttonVariants({ size: 'sm', variant: 'outline', className: ACTION })}>
          {t('open')}
        </Link>
      </BasicRow>
      <BasicRow icon={UserPlus} title={tIg('newFollowers')} hint={tIg('newFollowersBody')} muted testId="instagram:newFollowers">
        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold text-muted-foreground">
          <Ban className="size-3" aria-hidden />
          {tIg('unavailable')}
        </span>
      </BasicRow>
    </GroupedList>
  );
}
