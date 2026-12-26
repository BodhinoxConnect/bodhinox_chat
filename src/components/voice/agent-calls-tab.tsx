'use client';

// ca1-e the "Phone calls" tab of the agent editor (the sheet already says "voice" for voice notes). Two forms and two saves: the
// general form stays mounted while this tab is open, so typed text is not lost, and this tab sits outside that <form>.
import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Loader2, Phone, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';

import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';
import {
  MAX_CALL_SECONDS, MIN_CALL_SECONDS, VOICE_FORMALITIES, VOICE_GREETING_MAX, VOICE_LANGUAGES, VOICE_OPTIONS, VOICE_SPEEDS, type VoiceLanguage,
} from '@/lib/voice/config';
import { voiceAgentPublicEnabled } from '@/lib/voice/flag';
import type { VoiceProfile, VoiceProfilePage } from '@/lib/voice/settings';
import { ActionSettings } from './action-settings';
import { CaptureSettings } from './capture-settings';
import { TestCallPanel } from './test-call-panel';

const DEFAULT = 'default';
const trigger = 'min-h-11 w-full sm:min-h-9';
const CALL_MINUTES = Array.from({ length: (MAX_CALL_SECONDS - MIN_CALL_SECONDS) / 60 + 1 }, (_, i) => MIN_CALL_SECONDS / 60 + i);

/** Can this agent have the tab at all? A new agent and the unsaved stand-in (`synthetic`) have no row to hold a profile. */
export const agentMayTakeCalls = (agent: { synthetic?: boolean } | null): boolean =>
  voiceAgentPublicEnabled() && agent !== null && !agent.synthetic;

/** The plan includes AI phone calls and the member may use calls. The agent pages belong to AI, so a custom role is asked for calls. */
export function useAgentCalls(): boolean {
  const mayCall = useCan('send-messages', 'calls');
  const { data } = useWorkspaceChannels();
  return mayCall && data?.voice?.available === true;
}

/** A new main language: a voice belongs to one language, so the tested one of the new language is used again. */
export const withLanguage = (profile: VoiceProfile, language: VoiceLanguage): VoiceProfile => language === profile.language ? profile : {
  ...profile, language, voice_name: null, switch_languages: profile.switch_languages.filter((other) => other !== language),
};

/**
 * The agent editor's two tabs around its general form (`children`). They show only when the plan includes AI phone calls; until
 * that is known, or without it, only the form shows. The form keeps its place in the tree, so it never starts over.
 */
export function AgentCallsTabs({ agentId, children }: { agentId: string; children: ReactNode }) {
  const t = useTranslations('Voice.agentCalls');
  const available = useAgentCalls();
  const [tab, setTab] = useState<'general' | 'calls'>('general');
  const [opened, setOpened] = useState(false);
  return (
    <Tabs className="min-h-0 flex-1 gap-0" value={available ? tab : 'general'}
      onValueChange={(value) => { setTab(value === 'calls' ? 'calls' : 'general'); if (value === 'calls') setOpened(true); }}>
      {available && (
        <div className="border-border/50 border-b px-4 py-2">
          <TabsList aria-label={t('tabs')}>
            <TabsTrigger value="general" className="px-3">{t('general')}</TabsTrigger>
            <TabsTrigger value="calls" className="px-3" data-agent-calls-tab>{t('calls')}</TabsTrigger>
          </TabsList>
        </div>
      )}
      <TabsContent value="general" keepMounted className="flex min-h-0 flex-col" {...(available ? {} : { role: 'presentation', tabIndex: undefined })}>
        {children}
      </TabsContent>
      {available && (
        <TabsContent value="calls" keepMounted className="flex min-h-0 flex-col" data-support-area="khaga-ai.agents.calls">
          {opened && <AgentCallsTab agentId={agentId} />}
        </TabsContent>
      )}
    </Tabs>
  );
}

/**
 * The same settings, read only, and the test call for a member who may not open the editor (voice.use starts with agents). The
 * server decides again: it sends can_edit, and refuses a member without voice.use.
 */
export function AgentCallsButton({ agent }: { agent: { id: string; name: string; synthetic?: boolean } }) {
  const t = useTranslations('Voice.agentCalls');
  const available = useAgentCalls();
  const [open, setOpen] = useState(false);
  if (!agentMayTakeCalls(agent) || !available) return null;
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)} data-agent-calls-open><Phone aria-hidden />{t('calls')}</Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" size="lg" className="gap-0 p-0">
          <SheetHeader className="border-border/50 border-b pe-12">
            <SheetTitle><Bdi>{agent.name}</Bdi></SheetTitle>
            <SheetDescription>{t('calls')}</SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col" data-support-area="khaga-ai.agents.calls"><AgentCallsTab agentId={agent.id} /></div>
        </SheetContent>
      </Sheet>
    </>
  );
}

export function AgentCallsTab({ agentId }: { agentId: string }) {
  const t = useTranslations('Voice.agentCalls');
  const [page, setPage] = useState<VoiceProfilePage | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void authFetch(`/api/voice/agents/${agentId}/profile`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() as Promise<VoiceProfilePage> : null)).catch(() => null)
      .then((body) => { if (live) setPage(body ?? 'failed'); });
    return () => { live = false; };
  }, [agentId, attempt]);
  if (page === null) return <p role="status" className="text-muted-foreground p-4 text-sm">{t('loading')}</p>;
  if (page === 'failed') {
    return (
      <div role="alert" className="space-y-3 p-4 text-sm">
        <p>{t('loadFailed')}</p>
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => { setPage(null); setAttempt((n) => n + 1); }}>{t('retry')}</Button>
      </div>
    );
  }
  return <AgentCallsForm agentId={agentId} initial={page} />;
}

export function AgentCallsForm({ agentId, initial }: { agentId: string; initial: VoiceProfilePage }) {
  const t = useTranslations('Voice.agentCalls');
  const [page, setPage] = useState(initial);
  const [form, setForm] = useState(initial.profile);
  const [busy, setBusy] = useState(false);
  const locked = busy || !page.can_edit;
  const set = <K extends keyof VoiceProfile>(key: K, value: VoiceProfile[K]) => setForm((f) => ({ ...f, [key]: value }));
  const language = (code: VoiceLanguage) => t(`languages.${code}`);
  const voices = VOICE_OPTIONS.filter((voice) => voice.language === form.language);
  const saved = JSON.stringify(form) === JSON.stringify(page.profile);

  async function save() {
    setBusy(true);
    const response = await authFetch(`/api/voice/agents/${agentId}/profile`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...form, greeting: form.greeting?.trim() || null }),
    }).catch(() => null);
    const body = await response?.json().catch(() => null) as (VoiceProfilePage & { code?: string }) | null;
    setBusy(false);
    if (response?.ok && body?.profile) {
      setPage(body);
      setForm(body.profile);
      toast.success(t('saved'));
    } else toast.error(body?.code === 'plan_required' ? t('planRequired') : t('saveFailed'));
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {(!page.workspace.enabled || !page.has_line) && (
          <div className="border-border flex items-start gap-2 rounded-xl border p-3.5 text-sm" data-agent-calls-warning>
            <TriangleAlert className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0 space-y-1">
              {!page.workspace.enabled && <p>{t('workspaceOff')}</p>}
              {!page.has_line && <p>{t('noLine')}</p>}
              {page.can_edit && <Link href="/settings?tab=voice" className="text-primary inline-flex min-h-11 items-center font-medium hover:underline sm:min-h-0">{t('openSettings')}</Link>}
            </div>
          </div>
        )}
        {!page.can_edit && <p className="text-muted-foreground text-xs">{t('readOnly')}</p>}

        <form id="agent-calls-form" className="space-y-4" noValidate onSubmit={(e) => { e.preventDefault(); if (!locked) void save(); }}>
          <div className="border-border flex items-start justify-between gap-3 rounded-xl border p-3.5">
            <span className="text-sm font-medium" id="agent-calls-enabled-label">{t('enabled')}</span>
            <Switch checked={form.enabled} disabled={locked} aria-labelledby="agent-calls-enabled-label" onCheckedChange={(on: boolean) => set('enabled', on)} />
          </div>

          <div className="space-y-1">
            <Label htmlFor="agent-calls-language">{t('language')}</Label>
            <Select value={form.language} onValueChange={(value) => { if (value) setForm((f) => withLanguage(f, value)); }}>
              <SelectTrigger id="agent-calls-language" className={trigger} disabled={locked}><SelectValue>{(value: VoiceLanguage) => language(value)}</SelectValue></SelectTrigger>
              <SelectContent>{VOICE_LANGUAGES.map((code) => <SelectItem key={code} value={code}>{language(code)}</SelectItem>)}</SelectContent>
            </Select>
          </div>

          <fieldset className="border-border min-w-0 rounded-xl border p-3.5">
            <legend className="text-muted-foreground px-1.5 text-xs font-semibold">{t('switchTo')}</legend>
            {VOICE_LANGUAGES.filter((code) => code !== form.language).map((code) => (
              <div key={code} className="flex min-h-11 items-center justify-between gap-3">
                <span className="text-sm" id={`agent-calls-switch-${code}`}>{language(code)}</span>
                <Switch checked={form.switch_languages.includes(code)} disabled={locked} aria-labelledby={`agent-calls-switch-${code}`}
                  onCheckedChange={(on: boolean) => set('switch_languages',
                    VOICE_LANGUAGES.filter((other) => other !== form.language && (other === code ? on : form.switch_languages.includes(other))))} />
              </div>
            ))}
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="agent-calls-voice">{t('voice')}</Label>
              <Select value={form.voice_name ?? DEFAULT} onValueChange={(value) => { if (value) set('voice_name', value === DEFAULT ? null : value); }}>
                <SelectTrigger id="agent-calls-voice" className={trigger} disabled={locked}>
                  <SelectValue>{(value: string) => (value === DEFAULT ? t('testedVoice') : value)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT}>{t('testedVoice')}</SelectItem>
                  {voices.map((voice) => <SelectItem key={voice.name} value={voice.name}>{voice.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-calls-speed">{t('speed')}</Label>
              <Select value={form.speed} onValueChange={(value) => { if (value) set('speed', value); }}>
                <SelectTrigger id="agent-calls-speed" className={trigger} disabled={locked}>
                  <SelectValue>{(value: number) => t(`speeds.${VOICE_SPEEDS.find((speed) => speed.value === value)?.id ?? 'normal'}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>{VOICE_SPEEDS.map((speed) => <SelectItem key={speed.id} value={speed.value}>{t(`speeds.${speed.id}`)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-calls-style">{t('style')}</Label>
              <Select value={form.formality} onValueChange={(value) => { if (value) set('formality', value); }}>
                <SelectTrigger id="agent-calls-style" className={trigger} disabled={locked}>
                  <SelectValue>{(value: VoiceProfile['formality']) => t(`styles.${value}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>{VOICE_FORMALITIES.map((style) => <SelectItem key={style} value={style}>{t(`styles.${style}`)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-calls-longest">{t('longest')}</Label>
              <Select value={form.max_call_seconds ?? 0} onValueChange={(value) => { if (value !== null) set('max_call_seconds', value || null); }}>
                <SelectTrigger id="agent-calls-longest" className={trigger} disabled={locked}>
                  <SelectValue>{(value: number) => (value ? t('minutes', { count: Math.round(value / 60) })
                    : t('workspaceMinutes', { count: Math.round(page.workspace.default_max_call_seconds / 60) }))}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={0}>{t('workspaceMinutes', { count: Math.round(page.workspace.default_max_call_seconds / 60) })}</SelectItem>
                  {CALL_MINUTES.map((count) => <SelectItem key={count} value={count * 60}>{t('minutes', { count })}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="agent-calls-greeting">{t('greeting')}</Label>
            <p className="text-muted-foreground text-xs" id="agent-calls-opener">
              {t('openerFirst')} <q lang={form.language} dir="auto" className="customer-text">{page.openers[form.language]}</q>
            </p>
            <Textarea id="agent-calls-greeting" rows={3} maxLength={VOICE_GREETING_MAX} dir="auto" value={form.greeting ?? ''} disabled={locked}
              aria-describedby="agent-calls-opener agent-calls-greeting-hint" onChange={(e) => set('greeting', e.target.value || null)} />
            <p className="text-muted-foreground text-xs" id="agent-calls-greeting-hint">{t('greetingHint', { max: VOICE_GREETING_MAX })}</p>
          </div>
        </form>

        <CaptureSettings agentId={agentId} />

        <ActionSettings agentId={agentId} />

        <TestCallPanel agentId={agentId} />
      </div>
      {page.can_edit && (
        <div className="border-border/50 flex shrink-0 justify-end border-t p-4">
          <Button type="submit" form="agent-calls-form" className="min-h-11 sm:min-h-9" disabled={busy || saved} data-agent-calls-save>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {t('save')}
          </Button>
        </div>
      )}
    </div>
  );
}
