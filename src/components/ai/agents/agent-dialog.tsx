'use client';

// The agent editor (AI page, Agents tab): one sheet in four sections. About (name,
// role, tone, goal and instructions), Where and when (working hours and "Where this agent
// answers", the numbers and Instagram accounts, saved at once through
// PUT /api/ai/agents/:id/accounts), Replies and Hand over. A new agent picks its channels; after it
// is created the list chooses the exact accounts. Saves the rest through
// POST /api/ai/agents or PATCH /api/ai/agents/:id. The messages the AI may send
// are a list of their own, saved at once (agent-assets.tsx).

import { AiSparkles } from '@/components/ui/ai-sparkles';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { GroupedList, GroupedListField, groupedControl } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { HandoffOptionsFields } from '@/components/ai/handoff-options-fields';
import { WhereAiAnswers } from '@/components/ai/channels/where-ai-answers';
import type { AiChannelsView } from '@/lib/ai/agent-accounts-view';
import { optionsError } from '@/lib/ai/handoff-options';
import {
  AGENT_CHANNELS, AGENT_ROLES, AGENT_TONES, FOLLOWUP_MAX, QUICK_REPLY_TITLE_MAX, draftFromSentence, formFrom, formToBody,
  type AgentForm, type AgentFormErrors, type AgentView, type HoursMode, type VoiceNotes,
} from './agent-view';
import { AgentCallsTabs, agentMayTakeCalls } from '@/components/voice/agent-calls-tab';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { AgentAssets } from './agent-assets';
import { KhagaMini } from '@/components/ai/alive/khaga-mini';
import { TimePicker } from '@/components/ui/date-picker';

/** A row's own field: no box, its text at the end of the row like iOS. */
const inlineField = cn(groupedControl, 'min-w-0 flex-1 px-2 text-end');
const inlineSelect = cn(groupedControl, 'min-h-9 w-auto gap-1.5 pe-1 text-muted-foreground');
const stackedField = cn(groupedControl, '-mx-2 w-[calc(100%+1rem)] px-2');

type Section = 'about' | 'where' | 'replies' | 'handover';
const SECTIONS: Section[] = ['about', 'where', 'replies', 'handover'];
/** The section that holds each field, so a refused save opens the right one. */
const ERROR_SECTION: Record<keyof AgentFormErrors, Section> = {
  name: 'about', goal: 'about', channels: 'where', hours: 'where',
  quickReplies: 'replies', orderMax: 'replies', followup: 'replies', maxTurns: 'handover', handoff: 'handover',
};
const HOURS_MODES: HoursMode[] = ['always', 'during', 'outside'];
const MODE_LABEL = { always: 'editor.modeAlways', during: 'editor.modeDuring', outside: 'editor.modeOutside' } as const;

export function AgentDialog({ open, agent, takenNames, fallbackAvailable = false, voiceNotes = null, richRepliesAvailable = false, sellingAvailable = false, orderTaking = null, webchatAvailable = false, onOpenChange, onSaved, onChannelsChange, onOpenSetup }: {
  open: boolean;
  /** null: a new agent. */
  agent: AgentView | null;
  takenNames: readonly string[];
  /** Show the hand-over message and "hand the chat to" (GET /api/ai/agents `fallback_available`). */
  fallbackAvailable?: boolean;
  /** Show "Answer voice notes" (GET /api/ai/agents `voice_notes`); null: the deployment does not offer it. */
  voiceNotes?: VoiceNotes | null;
  /** Show "Buttons and ready-made messages" (GET /api/ai/agents `rich_replies_available`). */
  richRepliesAvailable?: boolean;
  /** Show "Let the AI show products and send a cart link" (GET /api/ai/agents `selling_available`). */
  sellingAvailable?: boolean;
  /** Show "Payment links up to" and "Follow-up message" (GET /api/ai/agents `order_taking_available`, v1.5-g), with `store_currency`. */
  orderTaking?: { currency: string | null } | null;
  /** Offer website chat (GET /api/ai/agents `webchat_available`, v1.5-i). */
  webchatAvailable?: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (agent: AgentView, created: boolean) => void;
  /** Hears "Where this agent answers" changes (the cards' counts). */
  onChannelsChange?: (view: AiChannelsView) => void;
  onOpenSetup?: () => void;
}) {
  const t = useTranslations('AiStudio');
  const [form, setForm] = useState<AgentForm>(() => formFrom(agent, orderTaking?.currency));
  const [errors, setErrors] = useState<AgentFormErrors>({});
  const [busy, setBusy] = useState(false);
  const [section, setSection] = useState<Section>('about');
  const showErrors = (next: AgentFormErrors) => {
    setErrors(next);
    const first = SECTIONS.find((key) => (Object.keys(next) as (keyof AgentFormErrors)[]).some((e) => next[e] && ERROR_SECTION[e] === key));
    if (first) setSection(first);
  };
  const set = <K extends keyof AgentForm>(key: K, value: AgentForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  const save = async () => {
    // An existing agent's channels follow "Where this agent answers", never this form.
    const built = formToBody(form, { isDefault: agent?.is_default === true, takenNames: takenNames.filter((n) => n !== agent?.name), channels: !agent, fallback: fallbackAvailable, voice: voiceNotes !== null, richReplies: richRepliesAvailable, selling: sellingAvailable, ...(orderTaking ? { orderTaking } : {}),
      ...(agent && webchatAvailable ? { webchat: agent.channels.includes('webchat') } : {}) });
    if (!built.ok) { showErrors(built.errors); return; }
    setErrors({});
    setBusy(true);
    try {
      const res = await authFetch(agent ? `/api/ai/agents/${agent.id}` : '/api/ai/agents', {
        method: agent ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(built.body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.code === 'name_taken') showErrors({ name: true });
        toast.error(data.error ?? t('agents.toasts.failed'));
        return;
      }
      onSaved({ ...data.agent, stats: agent?.stats ?? null }, !agent);
      onOpenChange(false);
    } catch {
      toast.error(t('agents.toasts.failed'));
    } finally {
      setBusy(false);
    }
  };

  // A new agent can start from one sentence: role, channels, a name and the
  // instructions are filled in here (no AI call) for the admin to review.
  const [sentence, setSentence] = useState('');
  const [filled, setFilled] = useState(false);
  const fillFromSentence = () => {
    const draft = draftFromSentence(sentence);
    if (!draft) return;
    const base = t('editor.sentence.name', { role: draft.role });
    const taken = new Set(takenNames.map((n) => n.toLowerCase()));
    let name = base;
    for (let i = 2; taken.has(name.toLowerCase()) && i < 100; i += 1) name = `${base} ${i}`;
    setForm((f) => ({
      ...f,
      name: f.name.trim() ? f.name : name,
      role: draft.role,
      channels: draft.channels,
      instructions: t('editor.sentence.instructions', { goal: draft.goal }),
    }));
    setErrors({});
    setFilled(true);
  };

  // Quick replies are an Instagram feature: shown only when this agent answers there.
  const onInstagram = (agent ? agent.channels : form.channels).includes('instagram');
  const setQuickReply = (index: number, value: string) =>
    set('quickReplies', form.quickReplies.map((v, i) => (i === index ? value : v)));

  const errorText = (key: keyof AgentFormErrors, message: string) => (errors[key] ? message : null);
  const toggle = (id: string, checked: boolean, onChange: (v: boolean) => void) => (
    <Switch checked={checked} aria-labelledby={id} onCheckedChange={onChange} />
  );
  // Every section stays mounted, so nothing typed or loading is lost when moving between them.
  const panel = (key: Section, children: React.ReactNode) => (
    <div key={key} hidden={section !== key} className="space-y-6">{children}</div>
  );

  const sections = (
    <SegmentedControl aria-label={t('editor.sections.label')} value={section} onValueChange={setSection}
      options={SECTIONS.map((key) => ({ value: key, label: t(`editor.sections.${key}`) }))} />
  );
  // ca1-e: where this workspace has AI phone calls, this form (with its own sections) is the first of two tabs.
  const takesCalls = agentMayTakeCalls(agent);
  const { data: channels } = useWorkspaceChannels();
  // Without the plan feature there are no tabs, and the sections stay in the header as always.
  const callsTab = takesCalls && channels?.voice?.available === true;
  const generalForm = (
      <>
        {callsTab && <div className="px-4 py-3">{sections}</div>}
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate>
          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto border-y border-separator bg-muted/40 px-4 py-5">
            {panel('about', (
              <>
                {!agent && (
                  <GroupedList footer={filled ? <span role="status">{t('editor.sentence.filled')}</span> : t('editor.sentence.hint')}>
                    <GroupedListField stacked htmlFor="agent-sentence"
                      label={<span className="flex items-center gap-1.5 font-medium"><AiSparkles className="size-4" />{t('editor.sentence.label')}</span>}>
                      <div className="flex w-full gap-2">
                        <Input id="agent-sentence" value={sentence} maxLength={300} placeholder={t('editor.sentence.placeholder')} className="h-9"
                          onChange={(e) => { setSentence(e.target.value); setFilled(false); }}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); fillFromSentence(); } }} />
                        <Button type="button" variant="secondary" data-ai="" className="min-h-11 shrink-0 sm:min-h-9" disabled={!sentence.trim()} onClick={fillFromSentence}>
                          {t('editor.sentence.apply')}
                        </Button>
                      </div>
                    </GroupedListField>
                  </GroupedList>
                )}
                <GroupedList>
                  <GroupedListField label={t('editor.name')} htmlFor="agent-name" error={errorText('name', t('editor.errors.name'))}>
                    <Input id="agent-name" value={form.name} maxLength={60} placeholder={t('editor.namePlaceholder')} className={inlineField}
                      aria-invalid={errors.name ? true : undefined} onChange={(e) => set('name', e.target.value)} />
                  </GroupedListField>
                  <GroupedListField label={t('editor.role')} htmlFor="agent-role">
                    <Select value={form.role} onValueChange={(v) => { if (v) set('role', v as AgentForm['role']); }}>
                      <SelectTrigger id="agent-role" className={inlineSelect}>
                        <SelectValue>{(v: string) => t(`agents.roles.${v}`)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {AGENT_ROLES.map((r) => <SelectItem key={r} value={r}>{t(`agents.roles.${r}`)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </GroupedListField>
                  <GroupedListField label={t('editor.tone')} htmlFor="agent-tone">
                    <Select value={form.tone} onValueChange={(v) => { if (v) set('tone', v as AgentForm['tone']); }}>
                      <SelectTrigger id="agent-tone" className={inlineSelect}>
                        <SelectValue>{(v: string | null) => t(v ? `agents.tones.${v}` : 'agents.toneUnset')}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {AGENT_TONES.map((tone) => <SelectItem key={tone} value={tone}>{t(`agents.tones.${tone}`)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </GroupedListField>
                </GroupedList>
                <GroupedList footer={agent?.is_default ? <SheetDescription className="text-footnote">{t('agents.defaultHint')}</SheetDescription> : undefined}>
                  <GroupedListField stacked label={t('editor.goal')} htmlFor="agent-goal" error={errorText('goal', t('editor.errors.goal'))}>
                    <Textarea id="agent-goal" rows={7} maxLength={4000} value={form.instructions} placeholder={t('editor.goalPlaceholder')}
                      className={cn(stackedField, 'min-h-40 resize-none leading-relaxed')}
                      aria-invalid={errors.goal ? true : undefined} onChange={(e) => set('instructions', e.target.value)} />
                  </GroupedListField>
                </GroupedList>
              </>
            ))}

            {panel('where', (
              <>
                {agent ? (
                  <>
                    <WhereAiAnswers agentId={agent.id} onChange={onChannelsChange} onOpenSetup={onOpenSetup ? () => { onOpenChange(false); onOpenSetup(); } : undefined} />
                    {webchatAvailable && (
                      <GroupedList>
                        <GroupedListField label={t('editor.webchatToggle')} labelId="agent-webchat-label">
                          {toggle('agent-webchat-label', form.webchat, (v) => set('webchat', v))}
                        </GroupedListField>
                      </GroupedList>
                    )}
                  </>
                ) : (
                  <GroupedList header={t('editor.channels')}
                    footer={errors.channels ? <span role="alert" className="font-medium text-destructive">{t('editor.errors.channels')}</span> : t('where.newAgentHint')}>
                    {AGENT_CHANNELS.filter((c) => c !== 'webchat' || webchatAvailable).map((c) => (
                      <GroupedListField key={c} label={t(`agents.channels.${c}`)} labelId={`agent-channel-${c}`}>
                        {toggle(`agent-channel-${c}`, form.channels.includes(c), (on) => set('channels', on ? [...form.channels, c] : form.channels.filter((x) => x !== c)))}
                      </GroupedListField>
                    ))}
                  </GroupedList>
                )}
                <GroupedList header={t('editor.hoursLegend')}
                  footer={form.mode !== 'always' ? <>{t('editor.overnightHint')} {t('editor.timezone')}</> : undefined}>
                  <GroupedListField stacked label={t('editor.hoursMode')}>
                    <SegmentedControl
                      aria-label={t('editor.hoursMode')}
                      value={form.mode}
                      onValueChange={(v) => set('mode', v)}
                      options={HOURS_MODES.map((m) => ({ value: m, label: t(MODE_LABEL[m]) }))}
                    />
                  </GroupedListField>
                  {form.mode !== 'always' && (
                    <>
                      <GroupedListField label={t('editor.from')} htmlFor="agent-from">
                        <TimePicker id="agent-from" label={t('editor.from')} value={form.from} onChange={(v) => set('from', v)} className="w-32" />
                      </GroupedListField>
                      <GroupedListField label={t('editor.to')} htmlFor="agent-to" error={errorText('hours', t('editor.errors.hours'))}>
                        <TimePicker id="agent-to" label={t('editor.to')} value={form.to} onChange={(v) => set('to', v)} className="w-32" />
                      </GroupedListField>
                    </>
                  )}
                </GroupedList>
              </>
            ))}

            {panel('replies', (
              <>
                {voiceNotes !== null && (
                  <GroupedList footer={voiceNotes === 'transcripts_off' ? t('editor.voiceNotes.transcriptsOff') : undefined}>
                    <GroupedListField label={t('editor.voiceNotes.label')} hint={t('editor.voiceNotes.hint')} labelId="agent-voice-label">
                      {toggle('agent-voice-label', form.answerVoiceNotes, (v) => set('answerVoiceNotes', v))}
                    </GroupedListField>
                  </GroupedList>
                )}
                {richRepliesAvailable && (
                  <GroupedList header={t('editor.richReplies.legend')}>
                    <GroupedListField label={t('editor.richReplies.label')} hint={t('editor.richReplies.hint')} labelId="agent-rich-label">
                      {toggle('agent-rich-label', form.richReplies, (v) => set('richReplies', v))}
                    </GroupedListField>
                    {sellingAvailable && form.richReplies && (
                      <GroupedListField label={t('editor.selling.label')} hint={t('editor.selling.hint')} labelId="agent-selling-label">
                        {toggle('agent-selling-label', form.selling, (v) => set('selling', v))}
                      </GroupedListField>
                    )}
                    {sellingAvailable && orderTaking && form.richReplies && form.selling && (
                      <>
                        <GroupedListField stacked htmlFor="agent-order-max" hint={t('editor.orderTaking.maxHint')}
                          label={`${t('editor.orderTaking.maxLabel')}${orderTaking.currency ? ` (${orderTaking.currency})` : ''}`}
                          error={errorText('orderMax', t('editor.orderTaking.maxError'))}>
                          <Input id="agent-order-max" inputMode="decimal" className="max-w-[12rem]" value={form.orderMax} maxLength={20}
                            aria-invalid={errors.orderMax ? true : undefined} onChange={(e) => set('orderMax', e.target.value)} />
                        </GroupedListField>
                        <GroupedListField stacked htmlFor="agent-followup" label={t('editor.orderTaking.followupLabel')} hint={t('editor.orderTaking.followupHint')}>
                          <Textarea id="agent-followup" rows={3} maxLength={FOLLOWUP_MAX} value={form.salesFollowupText}
                            aria-invalid={errors.followup ? true : undefined} onChange={(e) => set('salesFollowupText', e.target.value)} />
                        </GroupedListField>
                      </>
                    )}
                  </GroupedList>
                )}
                {richRepliesAvailable && form.richReplies && (agent && !agent.synthetic ? <AgentAssets agentId={agent.id} />
                  : <p className="px-4 text-footnote text-muted-foreground">{t('editor.richReplies.saveFirst')}</p>)}
                {onInstagram && (
                  <GroupedList header={t('editor.igQuickReplies.legend')}
                    footer={errors.quickReplies ? <span role="alert" className="font-medium text-destructive">{t('editor.igQuickReplies.error')}</span> : t('editor.igQuickReplies.hint')}>
                    {form.quickReplies.map((value, index) => (
                      <GroupedListField key={index} label={t('editor.igQuickReplies.label', { n: index + 1 })} htmlFor={`agent-quick-reply-${index}`}>
                        <Input id={`agent-quick-reply-${index}`} value={value} maxLength={QUICK_REPLY_TITLE_MAX} className={inlineField}
                          placeholder={index === 0 ? t('editor.igQuickReplies.placeholder') : undefined}
                          aria-invalid={errors.quickReplies ? true : undefined} onChange={(e) => setQuickReply(index, e.target.value)} />
                      </GroupedListField>
                    ))}
                  </GroupedList>
                )}
              </>
            ))}

            {panel('handover', (
              <>
                <GroupedList header={t('editor.handoffLegend')}>
                  <GroupedListField stacked label={t('editor.keywords')} hint={t('editor.keywordsHint')} htmlFor="agent-keywords">
                    <Input id="agent-keywords" value={form.keywords} maxLength={2000} placeholder={t('editor.keywordsPlaceholder')} className="h-9"
                      onChange={(e) => set('keywords', e.target.value)} />
                  </GroupedListField>
                  <GroupedListField label={t('editor.maxTurns')} hint={t('editor.maxTurnsHint')} htmlFor="agent-turns" error={errorText('maxTurns', t('editor.errors.maxTurns'))}>
                    <Input id="agent-turns" type="number" inputMode="numeric" min={0} max={50} className="w-20 text-center" value={form.maxTurns}
                      aria-invalid={errors.maxTurns ? true : undefined} onChange={(e) => set('maxTurns', e.target.value)} />
                  </GroupedListField>
                  <GroupedListField label={t('editor.unsure')} hint={t('editor.unsureHint')} labelId="agent-unsure-label">
                    {toggle('agent-unsure-label', form.unsure, (v) => set('unsure', v))}
                  </GroupedListField>
                  <GroupedListField label={t('editor.noKnowledge')} hint={t('editor.noKnowledgeHint')} labelId="agent-no-knowledge-label">
                    {toggle('agent-no-knowledge-label', form.noKnowledge, (v) => set('noKnowledge', v))}
                  </GroupedListField>
                </GroupedList>
                {fallbackAvailable && (
                  <HandoffOptionsFields idPrefix="agent-handoff" value={form.handoff} onChange={(v) => set('handoff', v)}
                    error={errors.handoff ? optionsError(form.handoff) : null} showInstagramNote={onInstagram} />
                )}
              </>
            ))}
          </div>
          <SheetFooter className="mt-0 flex-row justify-end">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>{t('common.cancel')}</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {agent ? t('editor.save') : t('editor.create')}
            </Button>
          </SheetFooter>
        </form>
      </>
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="lg" className="gap-0 p-0">
        <SheetHeader className="gap-3 pb-3">
          <div className="flex items-center gap-2.5 pe-10">
            <KhagaMini state={agent && !agent.enabled ? 'asleep' : 'idle'} />
            <SheetTitle className="min-w-0 truncate">{agent ? t('editor.editTitle', { name: agent.name }) : t('editor.newTitle')}</SheetTitle>
          </div>
          {!callsTab && sections}
        </SheetHeader>
        {agent && takesCalls ? <AgentCallsTabs agentId={agent.id}>{generalForm}</AgentCallsTabs> : generalForm}
      </SheetContent>
    </Sheet>
  );
}
