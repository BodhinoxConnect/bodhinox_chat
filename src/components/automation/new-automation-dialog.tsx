'use client';

/**
 * "New automation": a gallery, not a "Flow, rule or sequence?" question.
 * Channel tabs, then a goal filter, a trigger filter and a search box over one
 * grid: "Start from scratch" first, then the channel's rule templates and flow
 * templates, each card labelled Quick or Flow. Scratch asks for a name (and the
 * channel) and makes a blank flow; a blank rule or sequence is one quiet
 * button away for those who want one. A sequence runs on WhatsApp, and on
 * Instagram while Instagram is on (batch 7). The AI flow builder stays for WhatsApp.
 */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ArrowLeft, Clock, Loader2, MessageCircle, PhoneCall, Plus, Sparkles, UserPlus, Users, Workflow, Zap } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { AutomationGallery, type QuickCard, type TemplateSummary } from '@/components/flows/template-gallery';
import { AiGenerateButton, AiGoalField, useAiGenerate } from '@/components/flows/ai-generate-dialog';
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

/** Instagram's guided setups (src/app/(dashboard)/instagram/quick-automations), opened with ?wizard=. */
const GUIDED: Array<{ id: string; key: 'commentLinks' | 'growFollowers' | 'storyLeads'; icon: typeof Zap; trigger: string; goal: TemplateGoal }> = [
  { id: 'comment_links', key: 'commentLinks', icon: MessageCircle, trigger: 'ig_comment', goal: 'drive_traffic' },
  { id: 'grow_followers', key: 'growFollowers', icon: UserPlus, trigger: 'ig_comment', goal: 'grow_followers' },
  { id: 'story_leads', key: 'storyLeads', icon: Sparkles, trigger: 'ig_story_reply', goal: 'engage_audience' },
];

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
  return (
    <div role="radiogroup" aria-label={label} data-testid={testId}
      className="inline-flex w-fit max-w-full gap-0.5 overflow-x-auto rounded-xl bg-muted p-[3px] [scrollbar-width:none]">
      {options.map((option) => (
        <button key={option.value} type="button" role="radio" aria-checked={value === option.value} disabled={option.disabled}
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
  open, onOpenChange, channels, initialChannel, templates, creating, sequencesOn, onUseFlowTemplate, onCreate, onAiCreated, onlyKind, preferLastChannel,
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
  onAiCreated: (flowId: string) => void;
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
      <DialogContent className={cn('bg-popover text-popover-foreground', onlyKind
        ? 'slim-scroll max-h-[90vh] overflow-y-auto sm:max-w-md'
        : 'flex h-[min(46rem,calc(100dvh-2rem))] flex-col overflow-hidden sm:max-w-5xl')}>
        {open && (
          <DialogBody key={initialChannel} onlyKind={onlyKind} preferLastChannel={preferLastChannel} channels={offered.length ? offered : channels}
            initialChannel={offered.includes(initialChannel) ? initialChannel : (offered[0] ?? initialChannel)} templates={templates} creating={creating}
            sequencesOn={sequencesOn} onUseFlowTemplate={onUseFlowTemplate} onCreate={onCreate} onAiCreated={onAiCreated}
            onCancel={() => onOpenChange(false)} onBusyChange={setLocked} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function DialogBody({ channels, initialChannel, templates, creating, sequencesOn, onUseFlowTemplate, onCreate, onAiCreated, onCancel, onlyKind, onBusyChange, preferLastChannel }: {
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
  onAiCreated: (flowId: string) => void;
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
  const [mode, setMode] = useState<'gallery' | 'scratch' | 'ai'>(onlyKind ? 'scratch' : 'gallery');
  const [inDetail, setInDetail] = useState(false);
  const ai = useAiGenerate(onAiCreated);
  useEffect(() => { onBusyChange(ai.busy); }, [ai.busy, onBusyChange]);
  const tAi = useTranslations('AiFlowGenerator');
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
    onUse: () => router.push(`${channelPath('instagram', 'quickAutomations')}?wizard=${id}`),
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
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden />{t('backToTemplates')}
        </button>}
        <DialogHeader>
          <DialogTitle>{onlyKind ? t(`newTitle.${onlyKind}`) : t('scratchTitle')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{t('scratchDesc')}</DialogDescription>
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

  if (mode === 'ai') {
    return (
      <form className="flex min-h-0 flex-1 flex-col gap-5" data-ai-view onSubmit={(event) => { event.preventDefault(); void ai.generate(); }}>
        <button type="button" onClick={() => setMode('gallery')} disabled={ai.busy}
          className="inline-flex w-fit items-center gap-1.5 rounded-md text-[13px] font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50">
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden />{t('backToTemplates')}
        </button>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className="inline-flex size-7 items-center justify-center rounded-lg bg-violet-500/15 text-violet-600 dark:text-violet-300" aria-hidden><Sparkles className="size-4" /></span>
            {tAi('title')}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">{tAi('description')}</DialogDescription>
        </DialogHeader>
        <div className="w-full max-w-2xl"><AiGoalField goal={ai.goal} setGoal={ai.setGoal} busy={ai.busy} autoFocus /></div>
        <DialogFooter className="mt-auto">
          <AiGenerateButton busy={ai.busy} disabled={!ai.goal.trim()} onClick={() => void ai.generate()} />
        </DialogFooter>
      </form>
    );
  }

  return (
    <>
      <DialogHeader className={cn(inDetail && 'sr-only')}>
        <DialogTitle>{tList('createTitle')}</DialogTitle>
        <DialogDescription className="text-muted-foreground">{tList('createDesc')}</DialogDescription>
      </DialogHeader>
      {!inDetail && channelTabs('create-channel')}
      {/* ManyChat's "Save time with AI": the AI builder makes WhatsApp flows, so it is offered on WhatsApp. */}
      {channel === 'whatsapp' && !inDetail && (
        <div className="flex shrink-0 items-center gap-3 rounded-2xl border border-violet-500/25 bg-gradient-to-r from-violet-500/10 via-primary/5 to-transparent p-3 sm:p-4" data-ai-banner>
          <span className="hidden size-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/15 text-violet-600 sm:inline-flex dark:text-violet-300" aria-hidden>
            <Sparkles className="size-5" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm font-semibold text-foreground">{t('aiBannerTitle')}</span>
            <span className="hidden text-[13px] text-muted-foreground sm:block">{t('aiBannerHint')}</span>
          </span>
          <Button type="button" onClick={() => setMode('ai')} disabled={creating} className="shrink-0">
            <Sparkles className="size-4" aria-hidden />{t('aiBannerAction')}
          </Button>
        </div>
      )}
      <AutomationGallery
        key={channel}
        templates={flowTemplates}
        quick={quickCards}
        featured={guided}
        creating={creating}
        onUse={(slug) => onUseFlowTemplate(slug, channel)}
        onDetailChange={setInDetail}
        leading={(
          <button type="button" disabled={creating} onClick={() => setMode('scratch')}
            className="flex min-w-0 flex-col items-start gap-1.5 rounded-xl border border-dashed border-border bg-card p-3.5 text-left transition-[border-color,background-color,transform] duration-150 hover:border-primary hover:bg-muted/50 active:scale-[.985] focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50">
            <span className="mb-1 inline-flex h-[34px] w-[34px] items-center justify-center rounded-[10px] bg-primary/10 text-primary" aria-hidden>
              <Plus className="h-4 w-4" />
            </span>
            <span className="text-sm font-semibold text-foreground">{t('scratch')}</span>
            <span className="text-[13px] text-muted-foreground">{t('scratchHint')}</span>
          </button>
        )}
      />
    </>
  );
}
