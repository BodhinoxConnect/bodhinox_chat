'use client';

/**
 * "New automation": a gallery, not a "Flow, rule or sequence?" question.
 * Channel tabs, then a goal filter, a trigger filter and a search box over one
 * grid: "Start from scratch" first, then the channel's rule templates and flow
 * templates, each card labelled Quick or Flow. Scratch asks for a name (and the
 * channel) and makes a blank flow; a blank rule or sequence is one quiet
 * button away for those who want one. A sequence runs on WhatsApp, and on
 * Instagram while Instagram is on (batch 7). The AI flow builder drafts for WhatsApp, and for
 * Instagram when the server says so (AI_FLOW_GENERATOR_INSTAGRAM_ENABLED, GET /api/ai/generate-flow).
 */

import { SlidingPill } from '@/components/ui/sliding-pill';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { AiSparkles } from '@/components/ui/ai-sparkles';
import { ArrowRight, CalendarCheck, ChevronLeft, CircleHelp, Clock, LayoutGrid, Loader2, MessageCircle, Package, PhoneCall, Plus, Search, Sparkles, UserPlus, Users, Wand2, Workflow, Zap } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { AutomationGallery, PopularTemplates, type QuickCard, type TemplateSummary } from '@/components/flows/template-gallery';
import { AiGenerateButton, GOAL_MAX as AI_GOAL_MAX, useAiGenerate, useAiGenerateChannels } from '@/components/flows/ai-generate-dialog';
import { Textarea } from '@/components/ui/textarea';
import { KhagaSun3D } from '@/components/support/khaga-sun-3d';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { AUTOMATION_TEMPLATES, templateOnChannel, type TemplateSlug } from '@/lib/automations/templates';
import { channelPath } from '@/lib/channels/routes';
import type { TemplateGoal } from '@/lib/flows/types';
import { cn } from '@/lib/utils';
import type { Channel } from '@/types';
import type { AutomationKind } from './automation-items';

export const KIND_ICON: Record<AutomationKind, typeof Workflow> = { flow: Workflow, rule: Zap, sequence: Clock };
const RULE_TEMPLATES: TemplateSlug[] = ['welcome_message', 'out_of_office', 'lead_qualifier', 'follow_up_reminder'];
const RULE_ICON: Record<TemplateSlug, typeof Zap> = {
  welcome_message: MessageCircle, out_of_office: Clock, lead_qualifier: Users, follow_up_reminder: PhoneCall,
};
/** What each rule template is for, for the gallery's goal filter. */
const RULE_GOALS: Record<TemplateSlug, TemplateGoal[]> = {
  welcome_message: ['engage_audience'], out_of_office: ['engage_audience'], lead_qualifier: ['drive_traffic'], follow_up_reminder: ['engage_audience'],
};

/** Instagram's guided setups (src/components/instagram/guided-setup-sheet.tsx), opened over My Automations with ?wizard=. */
const GUIDED: Array<{ id: string; key: 'commentLinks' | 'growFollowers' | 'storyLeads'; icon: typeof Zap; trigger: string; goal: TemplateGoal }> = [
  { id: 'comment_links', key: 'commentLinks', icon: MessageCircle, trigger: 'ig_comment', goal: 'drive_traffic' },
  { id: 'grow_followers', key: 'growFollowers', icon: UserPlus, trigger: 'ig_comment', goal: 'grow_followers' },
  { id: 'story_leads', key: 'storyLeads', icon: Sparkles, trigger: 'ig_story_reply', goal: 'engage_audience' },
];

/** One-click ideas for the Khaga AI view: each fills the prompt with a full goal. */
const AI_IDEAS = [
  { key: 'orders', icon: Package },
  { key: 'leads', icon: UserPlus },
  { key: 'booking', icon: CalendarCheck },
  { key: 'faq', icon: CircleHelp },
] as const;

/** The same for an Instagram draft: comment to DM and story replies are the two new ones. */
const AI_IDEAS_INSTAGRAM = [
  { key: 'commentDm', icon: MessageCircle },
  { key: 'storyReply', icon: Sparkles },
  { key: 'leads', icon: UserPlus },
  { key: 'faq', icon: CircleHelp },
] as const;

/** The channel's badge beside its name (the Inbox's ChannelGlyph), the same in every Automation dialog and list. */
export function ChannelDotMark({ channel }: { channel: Channel }) {
  return <ChannelGlyph channel={channel} />;
}

/** A segmented control (the app's pill tabs). */
function Segmented<T extends string>({ label, value, options, onChange, testId }: {
  label: string;
  value: T;
  options: { value: T; label: React.ReactNode; disabled?: boolean; title?: string }[];
  onChange: (value: T) => void;
  testId?: string;
}) {
  // One Tab stop, on the choice that is picked (so a dialog opens with the ring there); the arrow keys move it.
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
    const next = radios[(radios.indexOf(event.target as HTMLButtonElement) + step + radios.length) % radios.length];
    next?.focus();
    next?.click();
  };
  return (
    <div role="radiogroup" aria-label={label} data-testid={testId} onKeyDown={onKeyDown}
      className="relative inline-flex w-fit max-w-full gap-0.5 overflow-x-auto rounded-xl bg-muted p-[3px] [scrollbar-width:none]">
      <SlidingPill />
      {options.map((option) => (
        <button key={option.value} type="button" role="radio" aria-checked={value === option.value} tabIndex={value === option.value ? 0 : -1} disabled={option.disabled}
          title={option.title} onClick={() => onChange(option.value)}
          className={cn('inline-flex h-[30px] shrink-0 items-center gap-2 whitespace-nowrap rounded-[9px] px-3 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50',
            value === option.value ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

export interface NewAutomationInput { name: string; kind: AutomationKind; channel: Channel }

/** The channel last picked in this dialog, kept for the browser tab so it reopens there (after Back from a guided setup, say). */
const LAST_CHANNEL_KEY = 'bodhinox:new-automation-channel';
function readLastChannel(): string | null {
  try { return window.sessionStorage.getItem(LAST_CHANNEL_KEY); } catch { return null; }
}
function rememberChannel(channel: Channel) {
  try { window.sessionStorage.setItem(LAST_CHANNEL_KEY, channel); } catch { /* private mode: nothing kept */ }
}

export function NewAutomationDialog({
  open, onOpenChange, channels, initialChannel, templates, creating, sequencesOn, onUseFlowTemplate, onCreate, onAiCreated, onGuidedSetup, onlyKind, preferLastChannel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The workspace's enabled channels. */
  channels: Channel[];
  initialChannel: Channel;
  /** Flow templates (each lists its channels, or none for every channel). */
  templates: TemplateSummary[];
  creating: boolean;
  /** Instagram sequences are available (Instagram is on). */
  sequencesOn: boolean;
  onUseFlowTemplate: (slug: string, channel: Channel) => void;
  onCreate: (input: NewAutomationInput) => Promise<void>;
  onAiCreated: (flowId: string, channel: Channel) => void;
  /** Opens an Instagram guided setup (its side sheet over My Automations). */
  onGuidedSetup: (wizard: string) => void;
  /** The Rules or Sequences tab: name it, pick the channel, create; no template gallery. */
  onlyKind?: 'rule' | 'sequence';
  /** No channel filter is on: open on the channel last picked here, when it is still offered. */
  preferLastChannel?: boolean;
}) {
  // An Instagram sequence needs Instagram's sequences on.
  const offered = onlyKind === 'sequence' && !sequencesOn ? channels.filter((c) => c === 'whatsapp') : channels;
  // While AI drafts a flow the dialog stays open (✕, Esc and a click outside wait), as the AI dialog did.
  const [locked, setLocked] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (next || !locked) onOpenChange(next); }}>
      {/* `sm:max-w-5xl`: shadcn's DialogContent bakes in `sm:max-w-sm`. */}
      <DialogContent data-support-area="automation.new" className={cn('bg-popover text-popover-foreground', onlyKind
        ? 'slim-scroll max-h-[90vh] overflow-y-auto sm:max-w-md'
        : 'flex h-[min(46rem,calc(100dvh-2rem))] flex-col overflow-hidden sm:max-w-5xl has-[[data-start-screen]]:h-auto has-[[data-start-screen]]:max-h-[calc(100dvh-2rem)]')}>
        {open && (
          <DialogBody key={initialChannel} onlyKind={onlyKind} preferLastChannel={preferLastChannel} channels={offered.length ? offered : channels}
            initialChannel={offered.includes(initialChannel) ? initialChannel : (offered[0] ?? initialChannel)} templates={templates} creating={creating}
            sequencesOn={sequencesOn} onUseFlowTemplate={onUseFlowTemplate} onCreate={onCreate} onAiCreated={onAiCreated} onGuidedSetup={onGuidedSetup}
            onCancel={() => onOpenChange(false)} onBusyChange={setLocked} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function DialogBody({ channels, initialChannel, templates, creating, sequencesOn, onUseFlowTemplate, onCreate, onAiCreated, onGuidedSetup, onCancel, onlyKind, onBusyChange, preferLastChannel }: {
  onlyKind?: 'rule' | 'sequence';
  preferLastChannel?: boolean;
  onBusyChange: (busy: boolean) => void;
  channels: Channel[];
  initialChannel: Channel;
  templates: TemplateSummary[];
  creating: boolean;
  sequencesOn: boolean;
  onUseFlowTemplate: (slug: string, channel: Channel) => void;
  onCreate: (input: NewAutomationInput) => Promise<void>;
  onAiCreated: (flowId: string, channel: Channel) => void;
  onGuidedSetup: (wizard: string) => void;
  onCancel: () => void;
}) {
  const t = useTranslations('AutomationList.dialog');
  const tList = useTranslations('Flows.list');
  const tChannel = useTranslations('Inbox.channel');
  // Read at render: the templates' own name/description are made at module load, before the browser has the messages.
  const tStarter = useTranslations('StarterAutomations');
  const router = useRouter();
  // The body mounts only while the dialog is open (in the browser), so the saved channel can be read here.
  const [channel, setChannelState] = useState<Channel>(() => {
    const last = preferLastChannel ? readLastChannel() : null;
    return channels.find((c) => c === last) ?? initialChannel;
  });
  const setChannel = (next: Channel) => { setChannelState(next); rememberChannel(next); };
  const [pickedMode, setMode] = useState<'gallery' | 'scratch' | 'ai' | 'guided'>(onlyKind ? 'scratch' : 'gallery');
  const [inDetail, setInDetail] = useState(false);
  // The start screen ("How do you want to start?") or the full template gallery, with what was picked on the start screen.
  const [screen, setScreen] = useState<'home' | 'templates'>('home');
  const [startQuery, setStartQuery] = useState('');
  const [startDetail, setStartDetail] = useState<TemplateSummary | null>(null);
  const openTemplates = (query = '', detail: TemplateSummary | null = null) => { setStartQuery(query); setStartDetail(detail); setScreen('templates'); };
  const aiChannels = useAiGenerateChannels(channels.includes('instagram'));
  const ai = useAiGenerate(onAiCreated, undefined, channel);
  // Switching to a channel the AI builder does not draft for leaves its view.
  const mode = pickedMode === 'ai' && !aiChannels.includes(channel) ? 'gallery' : pickedMode;
  useEffect(() => { onBusyChange(ai.busy); }, [ai.busy, onBusyChange]);
  const tAi = useTranslations('AiFlowGenerator');
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const tGallery = useTranslations('Flows.gallery');
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState(false);
  const sequenceAllowed = channel === 'whatsapp' || (sequencesOn && channel === 'instagram');

  const flowTemplates = templates.filter((tpl) => !tpl.channels || tpl.channels.includes(channel));
  const quickCards: QuickCard[] = RULE_TEMPLATES.filter((slug) => templateOnChannel(AUTOMATION_TEMPLATES[slug], channel)).map((slug) => {
    const tpl = AUTOMATION_TEMPLATES[slug];
    return {
      id: slug, name: tStarter(`${slug}.name`), description: tStarter(`${slug}.description`), icon: RULE_ICON[slug], trigger: tpl.trigger_type, goals: RULE_GOALS[slug],
      onUse: () => router.push(`${channelPath(channel, 'automationNew')}?template=${slug}`),
    };
  });
  // Instagram's guided setups (a few questions, then it is ready), first under Recommended as ManyChat's Quick Automations.
  const tQuick = useTranslations('Instagram.quickAutomations');
  const guided: QuickCard[] = channel === 'instagram' ? GUIDED.map(({ id, key, icon, trigger, goal }) => ({
    id, name: tQuick(`${key}.title`), description: tQuick(`${key}.description`), icon, trigger, goals: [goal],
    onUse: () => onGuidedSetup(id),
  })) : [];
  const create = async (kind: AutomationKind) => {
    const trimmed = name.trim();
    if (!trimmed) { setNameError(true); return; }
    await onCreate({ name: trimmed, kind, channel });
  };
  const channelTabs = (testId?: string) => channels.length > 1 && (
    <Segmented label={tList('chooseChannel')} value={channel} onChange={setChannel} testId={testId}
      options={channels.map((c) => ({ value: c, label: <><ChannelDotMark channel={c} />{tChannel(c)}</> }))} />
  );

  if (mode === 'scratch') {
    return (
      <form className={cn('flex flex-col gap-5', !onlyKind && 'min-h-0 flex-1')} onSubmit={(event) => { event.preventDefault(); void create(onlyKind ?? 'flow'); }}>
        {!onlyKind && <button type="button" onClick={() => setMode('gallery')}
          className="inline-flex w-fit items-center gap-1.5 rounded-md text-[13px] font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50">
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden />{t('backToTemplates')}
        </button>}
        <DialogHeader>
          <DialogTitle>{onlyKind ? t(`newTitle.${onlyKind}`) : t('scratchTitle')}</DialogTitle>
          <DialogDescription className="sr-only">{t('scratchDesc')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="new-automation-name" className="text-[13px] font-semibold text-foreground">{t('name')}</label>
          <Input id="new-automation-name" value={name} maxLength={100} autoFocus placeholder={tList('placeholderName')}
            aria-invalid={nameError || undefined} aria-describedby={nameError ? 'new-automation-name-error' : undefined}
            onChange={(e) => { setName(e.target.value); setNameError(false); }}
            className="rounded-xl border-transparent bg-muted shadow-none" />
          {nameError && <p id="new-automation-name-error" className="text-xs text-destructive">{t('nameRequired')}</p>}
        </div>
        {channels.length > 1 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-semibold text-foreground">{t('channel')}</span>
            {channelTabs()}
          </div>
        )}
        <DialogFooter className={cn('sm:justify-between', !onlyKind && 'mt-auto')}>
          {/* Not a flow? A blank rule or sequence, without asking everyone which kind they want. */}
          <div className={cn('flex flex-wrap items-center gap-1', onlyKind && 'hidden')}>
            <Button type="button" variant="ghost" size="sm" disabled={creating} onClick={() => void create('rule')}>
              <Zap className="h-3.5 w-3.5" aria-hidden />{t('blankRule')}
            </Button>
            {sequenceAllowed && (
              <Button type="button" variant="ghost" size="sm" disabled={creating} onClick={() => void create('sequence')}>
                <Clock className="h-3.5 w-3.5" aria-hidden />{t('blankSequence')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onCancel} disabled={creating}>{tList('cancel')}</Button>
            <Button type="submit" disabled={creating}>
              {creating && <Loader2 className="h-4 w-4 animate-spin" />}
              {onlyKind ? t('create') : tList('createBlank')}
            </Button>
          </div>
        </DialogFooter>
      </form>
    );
  }

  if (mode === 'guided') {
    // Instagram's guided setups, here in the window: each opens its short form as a side sheet over My Automations.
    return (
      <div className="flex flex-col gap-5" data-start-screen data-guided-view>
        <button type="button" onClick={() => setMode('gallery')}
          className="inline-flex w-fit items-center gap-1.5 rounded-md text-[13px] font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary">
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden />{t('backToTemplates')}
        </button>
        <DialogHeader>
          <DialogTitle>{t('guidedSetup')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{t('guidedSetupHint')}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {guided.map((card, i) => (
            <button key={card.id} type="button" disabled={creating} onClick={card.onUse}
              style={{ animationDelay: `${i * 40}ms` }}
              className="group/start flex min-w-0 animate-in items-center gap-3 rounded-2xl border border-border bg-card p-3 text-left sm:flex-col sm:items-start sm:gap-1 sm:p-4 fill-mode-both fade-in-0 slide-in-from-bottom-1 duration-300 transition-[border-color,box-shadow,transform] hover:-translate-y-0.5 hover:border-primary/60 hover:shadow-[0_12px_28px_-16px_rgb(15_23_42/0.4)] active:scale-[.985] focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50 motion-reduce:animate-none motion-reduce:hover:translate-y-0">
              <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-700 transition-transform duration-200 group-hover/start:scale-105 sm:mb-2 dark:text-emerald-300 motion-reduce:group-hover/start:scale-100" aria-hidden>
                <card.icon className="size-5" />
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-semibold text-foreground">{card.name}</span>
                <span className="text-[13px] leading-snug text-muted-foreground">{card.description}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (mode === 'ai') {
    return (
      // Khaga at the top, one big prompt card with Generate inside it, and ideas that fill the card in one click.
      <form className="relative flex min-h-0 flex-1 flex-col gap-3" data-ai-view onSubmit={(event) => { event.preventDefault(); void ai.generate(); }}>
        <div aria-hidden className="pointer-events-none absolute inset-x-0 -top-10 h-72 bg-[radial-gradient(55%_60%_at_50%_0%,oklch(0.62_0.17_295/0.13),transparent_72%)]" />
        <button type="button" onClick={() => setMode('gallery')} disabled={ai.busy}
          className="relative inline-flex w-fit items-center gap-1.5 rounded-md text-[13px] font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50">
          <ChevronLeft className="h-3.5 w-3.5" aria-hidden />{t('backToTemplates')}
        </button>
        <div className="relative mx-auto my-auto flex w-full max-w-2xl flex-col items-center gap-3.5 pb-2 text-center sm:gap-5">
          {/* Khaga lights up (his shining mood) while he drafts the flow. */}
          <KhagaSun3D mood={ai.busy ? 'shining' : 'happy'} className="size-14 sm:size-20 animate-in fade-in-0 zoom-in-75 duration-500 motion-reduce:animate-none" />
          <DialogHeader className="items-center gap-1.5 text-center">
            <DialogTitle className="text-xl font-semibold tracking-tight sm:text-2xl">{tAi('title')}</DialogTitle>
            <DialogDescription className="max-w-md text-sm text-muted-foreground">{tAi('description')}</DialogDescription>
            {aiChannels.length > 1 && (
              <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><ChannelDotMark channel={channel} />{tChannel(channel)}</p>
            )}
          </DialogHeader>
          <div className="w-full rounded-2xl border border-border bg-card text-left shadow-[0_18px_40px_-24px_rgb(15_23_42/0.35)] transition-[border-color,box-shadow] focus-within:border-primary/60 focus-within:shadow-[0_0_0_4px_color-mix(in_oklch,var(--primary)_14%,transparent),0_18px_40px_-24px_rgb(15_23_42/0.35)]">
            <Textarea
              ref={goalRef}
              id="ai-flow-goal"
              aria-label={tAi('goalLabel')}
              value={ai.goal}
              maxLength={AI_GOAL_MAX}
              rows={3}
              autoFocus
              placeholder={tAi('goalPlaceholder')}
              disabled={ai.busy}
              onChange={(e) => ai.setGoal(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void ai.generate(); } }}
              className="slim-scroll max-h-44 min-h-24 resize-none rounded-2xl border-0 bg-transparent! px-4 pt-4 text-[15px] leading-relaxed shadow-none! focus-visible:ring-0 disabled:bg-transparent! md:text-[15px]"
            />
            <div className="flex items-center justify-between gap-3 py-3 pr-3 pl-4">
              <span className="text-xs text-muted-foreground tabular-nums" aria-hidden>{ai.goal.length}/{AI_GOAL_MAX}</span>
              <AiGenerateButton busy={ai.busy} disabled={!ai.goal.trim()} onClick={() => void ai.generate()} className="rounded-full px-4" />
            </div>
          </div>
          <div className="flex w-full flex-col items-center gap-2">
            <p className="text-xs font-medium text-muted-foreground">{tAi('ideasLabel')}</p>
            <div className="slim-scroll -mx-1 flex max-w-full gap-2 overflow-x-auto px-1 pb-1 sm:flex-wrap sm:justify-center sm:overflow-visible">
              {(channel === 'instagram' ? AI_IDEAS_INSTAGRAM : AI_IDEAS).map(({ key, icon: Icon }) => (
                <button key={key} type="button" disabled={ai.busy} data-ai-idea={key}
                  onClick={() => { ai.setGoal(tAi(`ideas.${key}.goal`)); goalRef.current?.focus(); }}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-[13px] font-medium text-foreground transition-colors hover:border-primary/50 hover:bg-primary/5 focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50">
                  <Icon className="size-3.5 text-primary" aria-hidden />{tAi(`ideas.${key}.label`)}
                </button>
              ))}
            </div>
          </div>
          <p className="max-w-lg text-xs text-muted-foreground">{tAi('draftNote')}</p>
        </div>
      </form>
    );
  }

  if (screen === 'templates') {
    // The full gallery: categories, search and every template, with Back to the start screen.
    return (
      <>
        <DialogHeader className={cn(inDetail && 'sr-only')}>
          <DialogTitle>{t('useTemplate')}</DialogTitle>
          <DialogDescription className="sr-only">{t('useTemplateHint')}</DialogDescription>
        </DialogHeader>
        <AutomationGallery
          key={channel}
          templates={flowTemplates}
          quick={quickCards}
          featured={guided}
          creating={creating}
          onUse={(slug) => onUseFlowTemplate(slug, channel)}
          onDetailChange={setInDetail}
          onBack={() => { setInDetail(false); setScreen('home'); }}
          initialQuery={startQuery}
          initialDetail={startDetail}
        />
      </>
    );
  }

  // The start screen: one question, the ways to start, and a short Popular row.
  type StartCard = { key: string; icon: typeof Zap; title: string; hint: string; tone: string; dashed?: boolean; onClick: () => void; data?: Record<string, string> };
  const startCards: StartCard[] = [
    // Khaga drafts for the channels the server offers (WhatsApp always; Instagram behind its switch).
    ...(aiChannels.includes(channel)
      ? [{ key: 'ai', icon: AiSparkles, title: t('describeIt'), hint: t('describeItHint'), tone: 'bg-linear-to-br from-orange-500/14 via-pink-500/14 to-violet-500/18', onClick: () => setMode('ai'), data: { 'data-ai-banner': '' } }]
      : []),
    { key: 'templates', icon: LayoutGrid, title: t('useTemplate'), hint: t('useTemplateHint'), tone: 'bg-primary/10 text-primary', onClick: () => openTemplates() },
    { key: 'scratch', icon: Plus, title: t('scratch'), hint: t('scratchHint'), tone: 'bg-muted text-foreground', dashed: true, onClick: () => setMode('scratch') },
    // Instagram's guided setups (a few questions, then it is ready): their own card, the fourth once Khaga drafts Instagram flows too.
    ...(channel === 'instagram'
      ? [{ key: 'guided', icon: Wand2, title: t('guidedSetup'), hint: t('guidedSetupHint'), tone: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300', onClick: () => setMode('guided') }]
      : []),
  ];
  return (
    <>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3 sm:pr-8">
        <DialogHeader className="min-w-0 flex-1 basis-56">
          <DialogTitle>{tList('createTitle')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{t('startTitle')}</DialogDescription>
        </DialogHeader>
        {channelTabs('create-channel')}
      </div>
      <div data-start-screen className="slim-scroll -mx-1 min-h-0 flex-1 space-y-6 overflow-y-auto px-1 pb-1" key={channel}>
        <div className={cn('grid grid-cols-1 gap-3', startCards.length > 3 ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-3')}>
          {startCards.map((card, i) => (
            <button key={card.key} type="button" disabled={creating} onClick={card.onClick} {...card.data}
              style={{ animationDelay: `${i * 40}ms` }}
              className={cn('group/start flex min-w-0 animate-in items-center gap-3 rounded-2xl border bg-card p-3 text-left sm:flex-col sm:items-start sm:gap-1 sm:p-4 fill-mode-both fade-in-0 slide-in-from-bottom-1 duration-300 transition-[border-color,box-shadow,transform] hover:-translate-y-0.5 hover:border-primary/60 hover:shadow-[0_12px_28px_-16px_rgb(15_23_42/0.4)] active:scale-[.985] focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50 motion-reduce:animate-none motion-reduce:hover:translate-y-0',
                card.dashed ? 'border-dashed border-border' : 'border-border')}>
              <span className={cn('inline-flex size-10 shrink-0 items-center sm:mb-2 justify-center rounded-xl transition-transform duration-200 group-hover/start:scale-105 motion-reduce:group-hover/start:scale-100', card.tone)} aria-hidden>
                <card.icon className="size-5" />
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-semibold text-foreground">{card.title}</span>
                <span className="text-[13px] leading-snug text-muted-foreground">{card.hint}</span>
              </span>
            </button>
          ))}
        </div>
        <section aria-label={t('popular')} className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="flex-1 text-[13px] font-semibold text-foreground">{t('popular')}</h3>
            <div className="relative w-full min-[420px]:w-72">
              <label htmlFor="new-automation-search" className="sr-only">{tGallery('searchLabel')}</label>
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              {/* Typing here opens the full gallery with the search already in it. */}
              <Input id="new-automation-search" type="search" value="" placeholder={tGallery('searchPlaceholder')}
                onChange={(e) => { if (e.target.value) openTemplates(e.target.value); }}
                className="h-8 rounded-xl border-transparent bg-muted pl-9 text-[13px] shadow-none" />
            </div>
            <button type="button" onClick={() => openTemplates()}
              className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-primary">
              {t('seeAll')}<ArrowRight className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
          <PopularTemplates templates={flowTemplates} quick={quickCards} featured={guided} creating={creating} limit={8}
            onUse={(slug) => onUseFlowTemplate(slug, channel)} onDetails={(template) => openTemplates('', template)} />
        </section>
      </div>
    </>
  );
}
