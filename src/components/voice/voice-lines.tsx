'use client';

// ca1-e the phone numbers the AI answers, in Settings › AI phone calls. An admin changes a line's label and agent.
// ca3-b, only when the answer has its fields (VOICE_LINES_ENABLED): also what callers hear when no agent can answer, and line-onboarding.tsx.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';

import { useSettingsDraft } from '@/components/settings/settings-draft';
import { SettingsBlock, SettingsGroup } from '@/components/settings/settings-row';
import { Badge } from '@/components/ui/badge';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { authFetch } from '@/lib/auth/client';
import type { VoiceLineOnboarding, VoiceLineView } from '@/lib/voice/settings';
import { LineRelease, LineRent, LineRequest, LinesEnd, LINES_URL, refusal, useFocus, useSend, type ChangePage, type VoiceLinesPage } from './line-onboarding';

const FALLBACKS = ['message', 'forward'] as const satisfies readonly VoiceLineOnboarding['fallback'][];
const LINE_ERRORS = ['invalid', 'invalid_forward_number', 'forward_number_required', 'too_many'] as const;
type LineError = ReturnType<typeof refusal<(typeof LINE_ERRORS)[number]>>;
const phoneText = (line: VoiceLineView) => (line.forward_number ? `+${line.forward_number}` : '');
const NO_AGENT = 'none';

/** The changed fields of a line, or null when there is nothing to save. */
export function lineChange(line: VoiceLineView, label: string, agentId: string | null, callers?: { fallback: VoiceLineOnboarding['fallback']; phone: string }):
  { label?: string; agent_id?: string | null; fallback?: VoiceLineOnboarding['fallback']; forward_number?: string | null } | null {
  const change = {
    ...(label.trim() && label.trim() !== line.label ? { label: label.trim() } : {}),
    ...(agentId !== (line.agent?.id ?? null) ? { agent_id: agentId } : {}),
    ...(callers && callers.fallback !== line.fallback ? { fallback: callers.fallback } : {}),
    // With the message chosen a stored phone stays, with its test, unless it was emptied.
    ...(callers && callers.phone.trim() !== phoneText(line) && (callers.fallback === 'forward' || !callers.phone.trim()) ? { forward_number: callers.phone.trim() || null } : {}),
  };
  return Object.keys(change).length ? change : null;
}

/** `children`: what belongs to VOICE_LINES_ENABLED too (voice-rules.tsx), shown once the answer says that it is on. */
export function VoiceLines({ children }: { children?: ReactNode }) {
  const [page, setPage] = useState<VoiceLinesPage | 'failed' | null>(null);
  /** Only the newest look counts: an older answer may not know the last change. */
  const asked = useRef(0);
  const load = useCallback(() => {
    const turn = ++asked.current;
    return authFetch(LINES_URL, { cache: 'no-store' }).then((r) => (r.ok ? r.json() as Promise<VoiceLinesPage> : null)).catch(() => null)
      // A look that fails after a change keeps what is on the screen.
      .then((body) => { if (turn === asked.current) setPage((old) => body ?? (old === null ? 'failed' : old)); });
  }, []);
  useEffect(() => {
    const turns = asked;
    void load();
    return () => { turns.current++; };
  }, [load]);
  const change: ChangePage = (next) => {
    setPage((old) => (old && old !== 'failed' ? next(old) : old));
    if (page && page !== 'failed' && page.request !== undefined) void load();
  };
  return (
    <>
      <VoiceLinesView page={page} onRetry={() => { setPage(null); void load(); }} onPage={change} />
      {page && page !== 'failed' && page.request !== undefined && children}
    </>
  );
}

export function VoiceLinesView({ page, onRetry, onPage }: { page: VoiceLinesPage | 'failed' | null; onRetry: () => void; onPage: ChangePage }) {
  const t = useTranslations('Voice.lines');
  return (
    <SettingsGroup testId="voice-lines" title={t('title')} footer={t('help')}>
      {page === null ? <SettingsBlock><p role="status" className="text-muted-foreground text-sm">{t('loading')}</p></SettingsBlock>
        : page === 'failed' ? (
          <SettingsBlock className="flex flex-wrap items-center gap-3">
            <p role="alert" className="text-sm">{t('loadFailed')}</p>
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={onRetry}>{t('retry')}</Button>
          </SettingsBlock>
        ) : (
          <>
            {page.lines.length === 0 ? <SettingsBlock><p className="text-muted-foreground text-sm">{t('none')}</p></SettingsBlock>
              : page.lines.map((line) => <VoiceLineRow key={line.id} line={line} page={page} onPage={onPage} />)}
            {page.request !== undefined && <><LineRequest page={page} onPage={onPage} /><LinesEnd page={page} /></>}
          </>
        )}
    </SettingsGroup>
  );
}

function VoiceLineRow({ line, page, onPage }: { line: VoiceLineView; page: VoiceLinesPage; onPage: ChangePage }) {
  const t = useTranslations('Voice.lines');
  const { agents } = page;
  /** Only what was changed here: everything else follows the server. */
  const [draft, setDraft] = useState<{ label?: string; agentId?: string | null; fallback?: VoiceLineOnboarding['fallback']; phone?: string }>({});
  const [error, setError] = useState<LineError | null>(null);
  const { busy, send } = useSend();
  const focus = useFocus();
  const label = draft.label ?? line.label;
  const agentId = draft.agentId === undefined ? line.agent?.id ?? null : draft.agentId;
  const callers = line.fallback && { fallback: draft.fallback ?? line.fallback, phone: draft.phone ?? phoneText(line) };
  const change = lineChange(line, label, agentId, callers);
  const id = `voice-line-${line.id}`;
  const edit = (next: typeof draft) => { setDraft({ ...draft, ...next }); setError(null); };
  const show = (next: VoiceLineView | null) => onPage((old) => (next ? { ...old, lines: old.lines.map((other) => (other.id === next.id ? next : other)) } : old));

  async function save() {
    if (!change) return;
    setError(null);
    // The page's Save bar has no grey button for an empty name.
    if (!label.trim()) { setError('invalid'); focus(`${id}-label`); return; }
    const answer = await send<{ line?: VoiceLineView }>('PATCH', `/${line.id}`, change);
    if (!answer) return;
    if (answer.body?.line) {
      setDraft({});
      show(answer.body.line);
      toast.success(t('saved'));
      return;
    }
    const problem = refusal(answer.body ? { status: 0 } : answer, LINE_ERRORS);
    if (!callers) { toast.error(t('saveFailed')); return; }
    show(null);
    setError(problem);
    if (problem === 'invalid') focus(`${id}-label`);
    else if (LINE_ERRORS.some((code) => code === problem)) focus(`${id}-phone`);
  }
  // Asks before unsaved changes are left. With the switch off this screen never did.
  useSettingsDraft(`voice:line-${line.id}`, { dirty: !!callers && change !== null, saving: busy, save, discard: () => { setDraft({}); setError(null); } });
  const labelWrong = error === 'invalid', phoneWrong = error === 'invalid_forward_number' || error === 'forward_number_required' || error === 'too_many';
  const problem = error && (
    <p id={`${id}-error`} role="alert" className="text-destructive text-xs" data-line-error={error}>
      {labelWrong || phoneWrong ? t(`errors.${error}`) : t(`problems.${error as Exclude<LineError, (typeof LINE_ERRORS)[number]>}`)}
    </p>
  );

  return (
    <SettingsBlock className="space-y-3">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }} data-voice-line={line.id}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Ltr className="font-medium tabular-nums">{`+${line.phone_number}`}</Ltr>
          <Badge variant="secondary">{line.stage ? t(`stages.${line.stage}`) : t(`statuses.${line.status}`)}</Badge>
        </div>
        {/* By the status: the stage of an unpaid number, or of one being given back, does not say that it is paused. */}
        {callers && line.status !== 'active' && <p className="text-sm" data-line-about={line.status}>{t(line.status === 'pending' ? 'about.connecting' : 'about.paused')}</p>}
        {callers && <LineRent line={line} rentPaise={page.rent_paise} />}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${id}-label`}>{t('label')}</Label>
            <Input id={`${id}-label`} className="min-h-11 sm:min-h-9" value={label} maxLength={80} disabled={busy}
              aria-invalid={labelWrong || undefined} aria-describedby={labelWrong ? `${id}-error` : undefined} onChange={(e) => edit({ label: e.target.value })} />
            {labelWrong && problem}
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-agent`}>{t('agent')}</Label>
            <Select value={agentId ?? NO_AGENT} onValueChange={(value) => { if (value) edit({ agentId: value === NO_AGENT ? null : value }); }}>
              <SelectTrigger id={`${id}-agent`} className="min-h-11 w-full sm:min-h-9" disabled={busy}>
                <SelectValue>{(value: string) => <Bdi>{agents.find((agent) => agent.id === value)?.name ?? t('noAgent')}</Bdi>}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_AGENT}>{t('noAgent')}</SelectItem>
                {agents.map((agent) => <SelectItem key={agent.id} value={agent.id}><Bdi>{agent.name}</Bdi></SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>
        {!line.agent_answers && (
          <p className="flex items-start gap-2 text-sm" data-voice-line-refused>
            <TriangleAlert className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden />
            <span>{callers ? t('notAnswered') : t('refused')} {line.agent ? t('refusedAgentOff') : t('refusedNoAgent')}</span>
          </p>
        )}
        {callers && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${id}-fallback`}>{t('fallback.title')}</Label>
              <Select value={callers.fallback} onValueChange={(value) => { if (value) edit({ fallback: value }); }}>
                <SelectTrigger id={`${id}-fallback`} className="min-h-11 w-full sm:min-h-9" disabled={busy} aria-describedby={`${id}-fallback-hint`}>
                  <SelectValue>{(value: VoiceLineOnboarding['fallback']) => t(`fallback.${value}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>{FALLBACKS.map((value) => <SelectItem key={value} value={value}>{t(`fallback.${value}`)}</SelectItem>)}</SelectContent>
              </Select>
              <p id={`${id}-fallback-hint`} className="text-muted-foreground text-xs">{t(`fallback.${callers.fallback}Hint`)}</p>
            </div>
            {callers.fallback === 'forward' && (
              <div className="space-y-1">
                <Label htmlFor={`${id}-phone`}>{t('fallback.phone')}</Label>
                <Input id={`${id}-phone`} className="min-h-11 sm:min-h-9" type="tel" dir="ltr" autoComplete="off" value={callers.phone} maxLength={32} disabled={busy}
                  aria-invalid={phoneWrong || undefined} aria-describedby={phoneWrong ? `${id}-error ${id}-phone-hint` : `${id}-phone-hint`} onChange={(e) => edit({ phone: e.target.value })} />
                {phoneWrong && problem}
                {/* Our test holds for the stored number only. */}
                <p id={`${id}-phone-hint`} className="text-muted-foreground text-xs" data-line-tested={line.forward_tested === true && callers.phone.trim() === phoneText(line)}>
                  {t('fallback.phoneHint')} {t(line.forward_tested && callers.phone.trim() === phoneText(line) ? 'fallback.tested' : 'fallback.untested')}
                </p>
              </div>
            )}
            {callers.fallback === 'message' && line.forward_number && (
              <div className="space-y-1 text-sm" data-line-stored-phone>
                {callers.phone.trim() ? (
                  <>
                    <p>{t('fallback.stored')} <Ltr className="tabular-nums">{phoneText(line)}</Ltr></p>
                    <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy}
                      onClick={() => { edit({ phone: '' }); focus(`${id}-save`); }}>{t('fallback.remove')}</Button>
                  </>
                ) : <p role="status">{t('fallback.removing')}</p>}
              </div>
            )}
          </div>
        )}
        {!labelWrong && !phoneWrong && problem}
        <Button id={`${id}-save`} type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !change || !label.trim()}>{t('save')}</Button>
      </form>
      {callers && <LineRelease line={line} rent={page.rent_paise != null && !!line.rent_paid_to} onLine={show} />}
    </SettingsBlock>
  );
}
