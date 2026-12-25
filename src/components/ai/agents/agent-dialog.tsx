'use client';

// The agent editor (AI page, Agents tab): one sheet with name, role, goal and
// instructions, tone, handover rules, working hours and "Where this agent
// answers" (the numbers and Instagram accounts, saved at once through
// PUT /api/ai/agents/:id/accounts). A new agent picks its channels; after it
// is created the list chooses the exact accounts. Saves the rest through
// POST /api/ai/agents or PATCH /api/ai/agents/:id. The messages the AI may send
// are a list of their own, saved at once (agent-assets.tsx).

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, Wand2 } from 'lucide-react';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { InfoHint } from '@/components/ui/info-hint';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import { AgentAssets } from './agent-assets';

const trigger = 'min-h-11 w-full sm:min-h-9';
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
  const set = <K extends keyof AgentForm>(key: K, value: AgentForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  const save = async () => {
    // An existing agent's channels follow "Where this agent answers", never this form.
    const built = formToBody(form, { isDefault: agent?.is_default === true, takenNames: takenNames.filter((n) => n !== agent?.name), channels: !agent, fallback: fallbackAvailable, voice: voiceNotes !== null, richReplies: richRepliesAvailable, selling: sellingAvailable, ...(orderTaking ? { orderTaking } : {}),
      ...(agent && webchatAvailable ? { webchat: agent.channels.includes('webchat') } : {}) });
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({});
    setBusy(true);
    try {
      const res = await authFetch(agent ? `/api/ai/agents/${agent.id}` : '/api/ai/agents', {
        method: agent ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(built.body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.code === 'name_taken') setErrors({ name: true });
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

  const err = (key: keyof AgentFormErrors, message: string) =>
    errors[key] ? <p className="text-xs font-medium text-destructive" role="alert">{message}</p> : null;

  // ca1-e: where this workspace has AI phone calls, this form is the first of two tabs.
  const generalForm = (
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate>
         <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {!agent && (
            <div className="space-y-1.5 rounded-xl bg-muted/60 p-3">
              <div className="flex items-center gap-1">
                <Label htmlFor="agent-sentence" className="gap-1.5"><Wand2 className="size-4 text-primary" aria-hidden />{t('editor.sentence.label')}</Label>
                <InfoHint text={t('editor.sentence.hint')} />
              </div>
              <div className="flex gap-2">
                <Input id="agent-sentence" value={sentence} maxLength={300} placeholder={t('editor.sentence.placeholder')}
                  onChange={(e) => { setSentence(e.target.value); setFilled(false); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); fillFromSentence(); } }} />
                <Button type="button" variant="outline" className="min-h-11 shrink-0 sm:min-h-9" disabled={!sentence.trim()} onClick={fillFromSentence}>
                  {t('editor.sentence.apply')}
                </Button>
              </div>
              {filled && <p role="status" className="text-xs text-muted-foreground">{t('editor.sentence.filled')}</p>}
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="agent-name">{t('editor.name')}</Label>
              <Input id="agent-name" value={form.name} maxLength={60} placeholder={t('editor.namePlaceholder')}
                aria-invalid={errors.name ? true : undefined} onChange={(e) => set('name', e.target.value)} />
              {err('name', t('editor.errors.name'))}
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-role">{t('editor.role')}</Label>
              <Select value={form.role} onValueChange={(v) => { if (v) set('role', v as AgentForm['role']); }}>
                <SelectTrigger id="agent-role" className={trigger}>
                  <SelectValue>{(v: string) => t(`agents.roles.${v}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {AGENT_ROLES.map((r) => <SelectItem key={r} value={r}>{t(`agents.roles.${r}`)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="agent-goal">{t('editor.goal')}</Label>
            <Textarea id="agent-goal" rows={4} maxLength={4000} value={form.instructions} placeholder={t('editor.goalPlaceholder')}
              aria-invalid={errors.goal ? true : undefined} onChange={(e) => set('instructions', e.target.value)} />
            {err('goal', t('editor.errors.goal'))}
          </div>
          <div className="space-y-1">
            <Label htmlFor="agent-tone">{t('editor.tone')}</Label>
            <Select value={form.tone} onValueChange={(v) => { if (v) set('tone', v as AgentForm['tone']); }}>
              <SelectTrigger id="agent-tone" className={trigger}>
                <SelectValue>{(v: string) => t(`agents.tones.${v}`)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {AGENT_TONES.map((tone) => <SelectItem key={tone} value={tone}>{t(`agents.tones.${tone}`)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {agent ? (
            <section className="space-y-2" aria-labelledby="agent-where-label">
              <h3 id="agent-where-label" className="text-sm font-medium">{t('where.agentTitle')}</h3>
              <WhereAiAnswers agentId={agent.id} onChange={onChannelsChange} onOpenSetup={onOpenSetup ? () => { onOpenChange(false); onOpenSetup(); } : undefined} />
              {webchatAvailable && (
                <div className="flex items-start justify-between gap-3 rounded-xl border border-border p-3.5">
                  <span className="block min-w-0 text-sm font-medium" id="agent-webchat-label">{t('editor.webchatToggle')}</span>
                  <Switch checked={form.webchat} aria-labelledby="agent-webchat-label" onCheckedChange={(v: boolean) => set('webchat', v)} />
                </div>
              )}
            </section>
          ) : (
            <>
          <div className="space-y-1.5">
            <span className="text-sm font-medium" id="agent-channels-label">{t('editor.channels')}</span>
            <div className="flex flex-wrap gap-2" role="group" aria-labelledby="agent-channels-label">
              {AGENT_CHANNELS.filter((c) => c !== 'webchat' || webchatAvailable).map((c) => {
                const on = form.channels.includes(c);
                return (
                  <button key={c} type="button" aria-pressed={on}
                    className={cn('inline-flex min-h-11 items-center gap-1.5 rounded-full sm:min-h-8 border px-3 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                      on ? 'border-primary bg-primary-soft text-primary' : 'border-border bg-card text-muted-foreground hover:text-foreground')}
                    onClick={() => set('channels', on ? form.channels.filter((x) => x !== c) : [...form.channels, c])}>
                    <span aria-hidden className={cn('size-2 rounded-full', c === 'whatsapp' ? 'bg-emerald-500' : c === 'webchat' ? 'bg-sky-500' : 'bg-pink-500')} />
                    {t(`agents.channels.${c}`)}
                  </button>
                );
              })}
            </div>
            {err('channels', t('editor.errors.channels'))}
          </div>
            <p className="text-xs text-muted-foreground">{t('where.newAgentHint')}</p>
            </>
          )}

          {voiceNotes !== null && (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-border p-3.5">
              <span className="min-w-0 text-sm">
                <span className="block font-medium" id="agent-voice-label">{t('editor.voiceNotes.label')}</span>
                <span className="block text-xs text-muted-foreground">{t('editor.voiceNotes.hint')}</span>
                {voiceNotes === 'transcripts_off' && <span className="mt-1 block text-xs text-muted-foreground">{t('editor.voiceNotes.transcriptsOff')}</span>}
              </span>
              <Switch checked={form.answerVoiceNotes} aria-labelledby="agent-voice-label" onCheckedChange={(v: boolean) => set('answerVoiceNotes', v)} />
            </div>
          )}

          {onInstagram && (
            <fieldset className="min-w-0 space-y-3 rounded-xl border border-border p-3.5">
              <legend className="px-1.5 text-xs font-semibold text-muted-foreground">{t('editor.igQuickReplies.legend')}</legend>
              <p className="text-xs text-muted-foreground">{t('editor.igQuickReplies.hint')}</p>
              {form.quickReplies.map((value, index) => (
                <div key={index} className={cn('space-y-1', index > 0 && 'border-t border-border pt-3')}>
                  <Label htmlFor={`agent-quick-reply-${index}`}>{t('editor.igQuickReplies.label', { n: index + 1 })}</Label>
                  <Input id={`agent-quick-reply-${index}`} value={value} maxLength={QUICK_REPLY_TITLE_MAX}
                    placeholder={index === 0 ? t('editor.igQuickReplies.placeholder') : undefined}
                    aria-invalid={errors.quickReplies ? true : undefined} onChange={(e) => setQuickReply(index, e.target.value)} />
                </div>
              ))}
              {err('quickReplies', t('editor.igQuickReplies.error'))}
            </fieldset>
          )}

          {richRepliesAvailable && (
            <fieldset className="min-w-0 space-y-3 rounded-xl border border-border p-3.5">
              <legend className="px-1.5 text-xs font-semibold text-muted-foreground">{t('editor.richReplies.legend')}</legend>
              <div className="flex items-start justify-between gap-3">
                <span className="min-w-0 text-sm">
                  <span className="block font-medium" id="agent-rich-label">{t('editor.richReplies.label')}</span>
                  <span className="block text-xs text-muted-foreground">{t('editor.richReplies.hint')}</span>
                </span>
                <Switch checked={form.richReplies} aria-labelledby="agent-rich-label" onCheckedChange={(v: boolean) => set('richReplies', v)} />
              </div>
              {sellingAvailable && form.richReplies && (
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 text-sm">
                    <span className="block font-medium" id="agent-selling-label">{t('editor.selling.label')}</span>
                    <span className="block text-xs text-muted-foreground">{t('editor.selling.hint')}</span>
                  </span>
                  <Switch checked={form.selling} aria-labelledby="agent-selling-label" onCheckedChange={(v: boolean) => set('selling', v)} />
                </div>
              )}
              {sellingAvailable && orderTaking && form.richReplies && form.selling && (
                <>
                  <div className="space-y-1">
                    <Label htmlFor="agent-order-max">{t('editor.orderTaking.maxLabel')}{orderTaking.currency ? ` (${orderTaking.currency})` : ''}</Label>
                    <Input id="agent-order-max" inputMode="decimal" className="max-w-[12rem]" value={form.orderMax} maxLength={20}
                      aria-invalid={errors.orderMax ? true : undefined} onChange={(e) => set('orderMax', e.target.value)} />
                    <p className="text-xs text-muted-foreground">{t('editor.orderTaking.maxHint')}</p>
                    {err('orderMax', t('editor.orderTaking.maxError'))}
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="agent-followup">{t('editor.orderTaking.followupLabel')}</Label>
                    <Textarea id="agent-followup" rows={3} maxLength={FOLLOWUP_MAX} value={form.salesFollowupText}
                      aria-invalid={errors.followup ? true : undefined} onChange={(e) => set('salesFollowupText', e.target.value)} />
                    <p className="text-xs text-muted-foreground">{t('editor.orderTaking.followupHint')}</p>
                  </div>
                </>
              )}
              {form.richReplies && (agent && !agent.synthetic ? <AgentAssets agentId={agent.id} />
                : <p className="text-xs text-muted-foreground">{t('editor.richReplies.saveFirst')}</p>)}
            </fieldset>
          )}

          <fieldset className="min-w-0 space-y-3 rounded-xl border border-border p-3.5">
            <legend className="px-1.5 text-xs font-semibold text-muted-foreground">{t('editor.handoffLegend')}</legend>
            <div className="space-y-1">
              <Label htmlFor="agent-keywords">{t('editor.keywords')}</Label>
              <Input id="agent-keywords" value={form.keywords} maxLength={2000} placeholder={t('editor.keywordsPlaceholder')}
                onChange={(e) => set('keywords', e.target.value)} />
              <p className="text-xs text-muted-foreground">{t('editor.keywordsHint')}</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-turns">{t('editor.maxTurns')}</Label>
              <Input id="agent-turns" type="number" inputMode="numeric" min={0} max={50} className="max-w-[8rem]" value={form.maxTurns}
                aria-invalid={errors.maxTurns ? true : undefined} onChange={(e) => set('maxTurns', e.target.value)} />
              <p className="text-xs text-muted-foreground">{t('editor.maxTurnsHint')}</p>
              {err('maxTurns', t('editor.errors.maxTurns'))}
            </div>
            <div className="flex items-start justify-between gap-3 border-t border-border pt-3">
              <span className="min-w-0 text-sm">
                <span className="block font-medium" id="agent-unsure-label">{t('editor.unsure')}</span>
                <span className="block text-xs text-muted-foreground">{t('editor.unsureHint')}</span>
              </span>
              <Switch checked={form.unsure} aria-labelledby="agent-unsure-label" onCheckedChange={(v: boolean) => set('unsure', v)} />
            </div>
            <div className="flex items-start justify-between gap-3 border-t border-border pt-3">
              <span className="min-w-0 text-sm">
                <span className="block font-medium" id="agent-no-knowledge-label">{t('editor.noKnowledge')}</span>
                <span className="block text-xs text-muted-foreground">{t('editor.noKnowledgeHint')}</span>
              </span>
              <Switch checked={form.noKnowledge} aria-labelledby="agent-no-knowledge-label" onCheckedChange={(v: boolean) => set('noKnowledge', v)} />
            </div>
            {fallbackAvailable && (
              <div className="border-t border-border pt-3">
                <HandoffOptionsFields idPrefix="agent-handoff" value={form.handoff} onChange={(v) => set('handoff', v)}
                  error={errors.handoff ? optionsError(form.handoff) : null} showInstagramNote={onInstagram} />
              </div>
            )}
          </fieldset>

          <fieldset className="min-w-0 space-y-3 rounded-xl border border-border p-3.5">
            <legend className="px-1.5 text-xs font-semibold text-muted-foreground">{t('editor.hoursLegend')}</legend>
            <div className="space-y-1.5">
              <span className="text-sm font-medium">{t('editor.hoursMode')}</span>
              <SegmentedControl
                aria-label={t('editor.hoursMode')}
                value={form.mode}
                onValueChange={(v) => set('mode', v)}
                options={HOURS_MODES.map((m) => ({ value: m, label: t(MODE_LABEL[m]) }))}
              />
            </div>
            {form.mode !== 'always' && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="agent-from">{t('editor.from')}</Label>
                  <Input id="agent-from" type="time" value={form.from} onChange={(e) => set('from', e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="agent-to">{t('editor.to')}</Label>
                  <Input id="agent-to" type="time" value={form.to} onChange={(e) => set('to', e.target.value)} />
                </div>
              </div>
            )}
            {err('hours', t('editor.errors.hours'))}
            <p className="text-xs text-muted-foreground">{t('editor.overnightHint')}</p>
            <p className="text-xs text-muted-foreground">{t('editor.timezone')}</p>
          </fieldset>
         </div>
          <SheetFooter className="flex-row justify-end border-t border-border/50">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>{t('common.cancel')}</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {agent ? t('editor.save') : t('editor.create')}
            </Button>
          </SheetFooter>
        </form>
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="lg" className="gap-0 p-0">
        <SheetHeader className="border-b border-border/50 pr-12">
          <SheetTitle>{agent ? t('editor.editTitle', { name: agent.name }) : t('editor.newTitle')}</SheetTitle>
          {agent?.is_default && <SheetDescription>{t('agents.defaultHint')}</SheetDescription>}
        </SheetHeader>
        {agent && agentMayTakeCalls(agent) ? <AgentCallsTabs agentId={agent.id}>{generalForm}</AgentCallsTabs> : generalForm}
      </SheetContent>
    </Sheet>
  );
}
