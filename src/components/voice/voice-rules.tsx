'use client';

// ca3-d1, only while VOICE_LINES_ENABLED is on (voice-lines.tsx shows it then, call-detail.tsx when the call says so): the AI calling terms, the
// do-not-call list and the complaints in Settings › AI phone calls, and the same two on the page of one call. The server checks every change again.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup } from '@/components/settings/settings-row';
import { Badge } from '@/components/ui/badge';
import { Ltr } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TablePagination } from '@/components/ui/table-pagination';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import type { ComplaintInput, ComplaintResult, ComplaintView, RecordedComplaint } from '@/lib/voice/complaints';
import type { DncEntryView, ListedNumber } from '@/lib/voice/dnc-list';
import type { VoiceCallDetail } from '@/lib/voice/review';
import type { VoiceTermsView } from '@/lib/voice/terms';
import { refusal, useFocus, useSend } from './line-onboarding';
import { voiceCallPath } from './voice-call-row';

const URL = '/api/voice';
export const TALL = 'min-h-11 sm:min-h-9';
const KINDS = ['unwanted_call', 'ai_not_said', 'wrong_information', 'privacy', 'other'] as const satisfies readonly ComplaintInput['kind'][];
const SOURCES = ['caller', 'operator', 'authority', 'other'] as const satisfies readonly ComplaintInput['source'][];
const RESULTS = ['solved', 'not_ours', 'not_true'] as const satisfies readonly ComplaintResult[];

export type General = ReturnType<typeof refusal<never>>;
interface Listed<T> { items: T[]; total: number; page: number; page_size: number }

export async function read<T>(path: string): Promise<T | General> {
  const response = await authFetch(`${URL}${path}`, { cache: 'no-store' }).catch(() => null);
  const body = response?.ok ? await response.json().catch(() => null) as T | null : null;
  return body ?? refusal<never>({ status: response?.ok ? 0 : response?.status ?? 0 }, []);
}

/** One page of a list, read from the server again after every change: rows move up then. Null: the first look. `load` also gives what it found. */
function useList<T>(path: string) {
  const [list, setList] = useState<Listed<T> | General | null>(null);
  /** Only the newest look counts. */
  const asked = useRef(0);
  const load = useCallback((page: number) => {
    const turn = ++asked.current;
    return read<Listed<T>>(`${path}?page=${page}`)
      // The last row of the last page is gone.
      .then((found) => (typeof found !== 'string' && !found.items.length && found.total > 0 ? read<Listed<T>>(`${path}?page=${Math.ceil(found.total / found.page_size) - 1}`) : found))
      .then((found) => { if (turn === asked.current) setList(found); return found; });
  }, [path]);
  useEffect(() => {
    const turns = asked;
    void load(0);
    return () => { turns.current++; };
  }, [load]);
  return { list, load, page: list && typeof list !== 'string' ? list.page : 0, retry: () => { setList(null); void load(0); } };
}

function LoadFailed({ problem, onRetry }: { problem: General; onRetry: () => void }) {
  const t = useTranslations('Voice.lines');
  return (
    <SettingsBlock className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm" data-rules-failed={problem}>{t(`problems.${problem}`)}</p>
      <Button type="button" variant="outline" className={TALL} onClick={onRetry}>{t('retry')}</Button>
    </SettingsBlock>
  );
}

/** The rows of a list, or that it loads, failed or is empty, and its pages. */
function Rows<T extends { id: string }>({ list, title, empty, onRetry, onPage, children }: {
  list: Listed<T> | General | null; title: string; empty: string; onRetry: () => void; onPage: (page: number) => void; children: (item: T) => ReactNode;
}) {
  const t = useTranslations('Voice.rules');
  if (list === null) return <SettingsBlock><p role="status" className="text-muted-foreground text-sm">{t('loading')}</p></SettingsBlock>;
  if (typeof list === 'string') return <LoadFailed problem={list} onRetry={onRetry} />;
  if (!list.items.length) return <SettingsBlock><p className="text-muted-foreground text-sm">{empty}</p></SettingsBlock>;
  const from = list.page * list.page_size;
  return (
    <>
      <ul aria-label={title} className={SETTINGS_ROW_HAIRLINE}>
        {list.items.map((item) => <li key={item.id} className={cn(SETTINGS_ROW_HAIRLINE, 'space-y-2 px-4 py-3.5 text-sm')} data-rules-row={item.id}>{children(item)}</li>)}
      </ul>
      {list.total > list.page_size && (
        <TablePagination className={SETTINGS_ROW_HAIRLINE} page={list.page} totalPages={Math.ceil(list.total / list.page_size)} onPageChange={onPage}
          summary={t('pages.summary', { from: from + 1, to: from + list.items.length, total: list.total })}
          labels={{ nav: title, previous: t('pages.previous'), next: t('pages.next'), page: (n) => t('pages.page', { n }) }} />
      )}
    </>
  );
}

/** The page of the call says so itself when this member may not see the call, or it is gone. */
function CallLink({ id }: { id: string | null }) {
  const t = useTranslations('Voice.calls');
  return id && <Link href={voiceCallPath(id)} className="text-primary inline-flex min-h-11 items-center font-medium hover:underline sm:min-h-0">{t('openCall')}</Link>;
}

export function VoiceRules() {
  return <><CallingTerms /><DncList /><Complaints /></>;
}

const TERMS = 'voice-calling-terms';

/** Nothing while there is no text to accept. */
export function CallingTerms() {
  const t = useTranslations('Voice.rules.terms');
  const tLines = useTranslations('Voice.lines');
  const { formatDate } = useWorkspaceTime();
  const owner = useCan('transfer-ownership');
  const { busy, send } = useSend(URL);
  const focus = useFocus();
  const [terms, setTerms] = useState<VoiceTermsView | General | null>(null);
  const [error, setError] = useState<'terms_changed' | General | null>(null);
  const load = useCallback(() => read<{ terms: VoiceTermsView }>('/terms').then((found) => (typeof found === 'string' ? found : found.terms)), []);
  useEffect(() => {
    let live = true;
    void load().then((found) => { if (live) setTerms(found); });
    return () => { live = false; };
  }, [load]);

  async function accept(version: string) {
    setError(null);
    const answer = await send<{ terms: VoiceTermsView }>('POST', '/terms', { version });
    if (!answer) return;
    if (answer.body) {
      setTerms(answer.body.terms);
      toast.success(t('done'));
    } else {
      const now = await load();
      setTerms(now);
      // The answer can be lost after the terms were accepted.
      if (typeof now !== 'string' && now.version === version && now.accepted_at) toast.success(t('done'));
      else setError(refusal<'terms_changed'>(answer, ['terms_changed']));
    }
    focus(TERMS);
  }

  if (terms === null || (typeof terms !== 'string' && terms.version === null)) return null;
  const { version, accepted_at } = typeof terms === 'string' ? { version: null, accepted_at: null } : terms;
  return (
    <SettingsGroup testId="voice-terms" title={t('title')}>
      {typeof terms === 'string' ? <LoadFailed problem={terms} onRetry={() => void load().then(setTerms)} /> : (
        <div id={TERMS} role="group" aria-label={t('title')} tabIndex={-1} className="space-y-3 px-4 py-3.5 text-sm outline-none" data-voice-terms={accepted_at ? 'accepted' : 'open'}>
          {error && <p role="alert" className="text-destructive" data-rules-error={error}>{error === 'terms_changed' ? t('changed') : tLines(`problems.${error}`)}</p>}
          <p>{accepted_at ? t('accepted', { version: version!, date: formatDate(accepted_at, 'date') }) : t('open', { version: version! })}</p>
          {!accepted_at && <p className="text-muted-foreground">{t('why')}</p>}
          <a href="/calling-terms" target="_blank" rel="noopener" className="text-primary inline-flex min-h-11 items-center font-medium hover:underline sm:min-h-0">{t('read')}</a>
          {!accepted_at && (owner
            ? <div><Button type="button" className={TALL} disabled={busy} aria-busy={busy || undefined} onClick={() => void accept(version!)}>{busy && <Loader2 aria-hidden className="animate-spin" />}{t('accept')}</Button></div>
            : <p className="text-muted-foreground">{t('ownerOnly')}</p>)}
        </div>
      )}
    </SettingsGroup>
  );
}

const DNC = 'voice-dnc';
/** Stored without its plus; a masked one already reads as it should. */
const shownNumber = (entry: DncEntryView) => entry.phone_number.replace(/^(?=\d+$)/, '+');
const DNC_ERRORS = ['invalid_phone', 'from_complaint', 'not_found'] as const;

export function DncList() {
  const t = useTranslations('Voice.rules.dnc');
  const tLines = useTranslations('Voice.lines');
  const confirm = useConfirm();
  const { formatDate } = useWorkspaceTime();
  const { list, load, page, retry } = useList<DncEntryView>('/dnc');
  const { busy, send } = useSend(URL);
  const focus = useFocus();
  const [phone, setPhone] = useState('');
  const [error, setError] = useState<{ adding: boolean; code: (typeof DNC_ERRORS)[number] | General } | null>(null);

  async function add() {
    setError(null);
    const answer = phone.trim() ? await send<{ do_not_call: 'listed' }>('POST', '/dnc', { phone: phone.trim() }) : { body: null, status: 400, code: 'invalid_phone' };
    if (!answer) return;
    if (answer.body) {
      setPhone('');
      toast.success(t('added'));
      void load(0);
    } else setError({ adding: true, code: refusal(answer, DNC_ERRORS) });
    focus(`${DNC}-phone`);
  }

  async function remove(entry: DncEntryView) {
    if (!(await confirm({ title: t('removeTitle'), body: <><p><Ltr className="text-foreground font-medium tabular-nums">{shownNumber(entry)}</Ltr></p>{t('removeBody')}</>, confirmLabel: t('removeConfirm'), destructive: true }))) return;
    setError(null);
    const answer = await send<{ ok: true }>('DELETE', `/dnc/${entry.id}`, { asked_again: true });
    if (!answer) return;
    if (answer.body) toast.success(t('removed'));
    else setError({ adding: false, code: refusal(answer, DNC_ERRORS) });
    await load(page);
    focus(DNC);
  }

  const problem = error && (
    <p id={`${DNC}-error`} role="alert" className="text-destructive text-sm" data-rules-error={error.code}>
      {DNC_ERRORS.some((code) => code === error.code) ? t(`errors.${error.code as (typeof DNC_ERRORS)[number]}`) : tLines(`problems.${error.code as General}`)}
    </p>
  );
  return (
    <div id={DNC} role="group" aria-label={t('title')} tabIndex={-1} className="outline-none">
      <SettingsGroup testId="voice-dnc" title={t('title')}>
        <SettingsBlock className="space-y-3">
          <p className="text-muted-foreground text-sm">{t('help')}</p>
          <form className="space-y-1" noValidate onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <Label htmlFor={`${DNC}-phone`}>{t('phone')}</Label>
            <div className="flex flex-wrap gap-2">
              <Input id={`${DNC}-phone`} className={cn(TALL, 'w-full sm:w-64')} type="tel" dir="ltr" autoComplete="off" maxLength={40} value={phone} readOnly={busy}
                aria-invalid={error?.adding || undefined} aria-describedby={error?.adding ? `${DNC}-error ${DNC}-hint` : `${DNC}-hint`}
                onChange={(e) => { setPhone(e.target.value); setError(null); }} />
              <Button type="submit" className={TALL} disabled={busy}>{t('add')}</Button>
            </div>
            {error?.adding && problem}
            <p id={`${DNC}-hint`} className="text-muted-foreground text-xs">{t.rich('hint', { n: (chunks) => <bdi dir="ltr" className="whitespace-nowrap">{chunks}</bdi> })}</p>
          </form>
        </SettingsBlock>
        {error && !error.adding && <SettingsBlock>{problem}</SettingsBlock>}
        <Rows list={list} title={t('title')} empty={t('empty')} onRetry={retry} onPage={(next) => void load(next)}>
          {(entry) => {
            const number = shownNumber(entry);
            return (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1" data-dnc-source={entry.source}>
                <div className="min-w-0 flex-[1_1_14rem]">
                  <Ltr className="font-medium tabular-nums">{number}</Ltr>
                  <p className="text-muted-foreground">{t(`sources.${entry.source}`, { date: formatDate(entry.created_at, 'date') })}</p>
                  {entry.source === 'complaint' && <p className="text-muted-foreground">{t('fromComplaint')}</p>}
                </div>
                <CallLink id={entry.call_id} />
                {entry.source !== 'complaint' && (
                  <Button type="button" variant="outline" className={TALL} disabled={busy} aria-label={t('removeNumber', { number })} onClick={() => void remove(entry)}>{t('remove')}</Button>
                )}
              </div>
            );
          }}
        </Rows>
      </SettingsGroup>
    </div>
  );
}

/** A choice of codes. Null: nothing chosen yet. */
export function Choice<C extends string>({ id, label, codes, value, text, disabled, error, hint, onChange }: {
  id: string; label: string; codes: readonly C[]; value: C | null; text: (code: C) => string; disabled: boolean; error?: string | null; hint?: string | null; onChange: (code: C) => void;
}) {
  const t = useTranslations('Voice.rules');
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={(next) => { if (next) onChange(next); }}>
        <SelectTrigger id={id} className={cn(TALL, 'w-full')} disabled={disabled} aria-invalid={error ? true : undefined}
          aria-describedby={[error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(' ') || undefined}>
          <SelectValue>{(chosen: C | null) => (chosen ? text(chosen) : t('choose'))}</SelectValue>
        </SelectTrigger>
        <SelectContent>{codes.map((code) => <SelectItem key={code} value={code}>{text(code)}</SelectItem>)}</SelectContent>
      </Select>
      {error && <p id={`${id}-error`} role="alert" className="text-destructive text-xs">{error}</p>}
      {hint && <p id={`${id}-hint`} className="text-muted-foreground text-xs">{hint}</p>}
    </div>
  );
}

const COMPLAINT = 'voice-complaint';

/** Writing a complaint down, of a call or without one. `lists`: the call has a number, which an unwanted call puts on the list. `onUnsure`: no clear answer came, so
 * it may be saved. */
export function ComplaintForm({ callId, lists = false, onDone, onUnsure, onClose }: {
  callId: string | null; lists?: boolean; onDone: (listed: ListedNumber | null) => void; onUnsure?: () => void; onClose: () => void;
}) {
  const t = useTranslations('Voice.rules.complaints');
  const tLines = useTranslations('Voice.lines');
  const { busy, send } = useSend(URL);
  const focus = useFocus();
  const [kind, setKind] = useState<ComplaintInput['kind'] | null>(null);
  const [source, setSource] = useState<ComplaintInput['source']>('caller');
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<General | null>(null);

  async function record() {
    setError(null);
    setMissing(!kind);
    if (!kind) { focus(`${COMPLAINT}-kind`); return; }
    const answer = await send<RecordedComplaint>('POST', '/complaints', { kind, source, call_id: callId });
    if (!answer) return;
    if (!answer.body) {
      const problem = refusal<never>(answer, []);
      setError(problem);
      if (problem === 'failed') onUnsure?.();
      focus(`${COMPLAINT}-save`);
      return;
    }
    toast.success(t('recorded'));
    onDone(answer.body.do_not_call);
  }

  return (
    <form className="space-y-3 text-sm" noValidate aria-label={t('record')} onSubmit={(e) => { e.preventDefault(); void record(); }} data-complaint-form>
      <div className="grid gap-3 sm:grid-cols-2">
        <Choice id={`${COMPLAINT}-kind`} label={t('kind')} codes={KINDS} value={kind} text={(code) => t(`kinds.${code}`)} disabled={busy}
          error={missing ? t('kindRequired') : null} hint={kind === 'unwanted_call' ? t(lists ? 'alsoListed' : 'notListed') : null}
          onChange={(next) => { setKind(next); setMissing(false); }} />
        <Choice id={`${COMPLAINT}-source`} label={t('source')} codes={SOURCES} value={source} text={(code) => t(`sources.${code}`)} disabled={busy} onChange={setSource} />
      </div>
      {error && <p role="alert" className="text-destructive" data-rules-error={error}>{error === 'failed' ? t('errors.failed') : tLines(`problems.${error}`)}</p>}
      <div className="flex flex-wrap gap-2">
        <Button id={`${COMPLAINT}-save`} type="submit" className={TALL} disabled={busy} aria-busy={busy || undefined}>{busy && <Loader2 aria-hidden className="animate-spin" />}{t('save')}</Button>
        <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={onClose}>{t('cancel')}</Button>
      </div>
    </form>
  );
}

const COMPLAINTS = 'voice-complaints';
const COMPLAINT_ERRORS = ['complaint_closed', 'complaint_by_staff'] as const;

export function Complaints() {
  const t = useTranslations('Voice.rules.complaints');
  const tLines = useTranslations('Voice.lines');
  const { formatDate } = useWorkspaceTime();
  const { list, load, page, retry } = useList<ComplaintView>('/complaints');
  const { busy, send } = useSend(URL);
  const focus = useFocus();
  const [recording, setRecording] = useState(false);
  const [closing, setClosing] = useState<{ id: string; result: ComplaintResult | null } | null>(null);
  const [error, setError] = useState<(typeof COMPLAINT_ERRORS)[number] | General | null>(null);

  async function close(id: string, result: ComplaintResult) {
    setError(null);
    const answer = await send<{ complaint: ComplaintView }>('PATCH', `/complaints/${id}`, { result });
    if (!answer) return;
    setClosing(null);
    const now = await load(page);
    // The answer can be lost after the complaint was closed.
    if (answer.body || (typeof now !== 'string' && now.items.some((item) => item.id === id && item.closed_at && item.result === result))) toast.success(t('closed'));
    else setError(refusal(answer, COMPLAINT_ERRORS));
    focus(COMPLAINTS);
  }

  return (
    <div id={COMPLAINTS} role="group" aria-label={t('title')} tabIndex={-1} className="outline-none">
      <SettingsGroup testId="voice-complaints" title={t('title')}>
        <SettingsBlock className="space-y-3">
          <p className="text-muted-foreground text-sm">{t('help')}</p>
          {recording ? <ComplaintForm callId={null} onDone={() => { setRecording(false); void load(0); focus(COMPLAINTS); }}
            onUnsure={() => void load(0)} onClose={() => { setRecording(false); void load(page); focus(COMPLAINTS); }} />
            : <Button type="button" variant="outline" className={TALL} onClick={() => { setRecording(true); focus(`${COMPLAINT}-kind`); }}>{t('record')}</Button>}
        </SettingsBlock>
        {error && (
          <SettingsBlock>
            <p role="alert" className="text-destructive text-sm" data-rules-error={error}>
              {error === 'complaint_closed' || error === 'complaint_by_staff' ? t(`errors.${error}`) : tLines(`problems.${error}`)}
            </p>
          </SettingsBlock>
        )}
        <Rows list={list} title={t('title')} empty={t('empty')} onRetry={retry} onPage={(next) => { setClosing(null); void load(next); }}>
          {(item) => (
            <div className="space-y-3" data-complaint={item.closed_at ? 'closed' : 'open'}>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <div className="min-w-0 flex-[1_1_14rem]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{t(`kinds.${item.kind}`)}</span>
                    <Badge variant="secondary">{t(item.closed_at ? 'states.closed' : 'states.open')}</Badge>
                  </div>
                  <p className="text-muted-foreground">{t('from', { source: t(`sources.${item.source}`), date: formatDate(item.created_at, 'date') })}</p>
                  {item.closed_at && item.result && <p>{t('closedAs', { result: t(`results.${item.result}`), date: formatDate(item.closed_at, 'date') })}</p>}
                  {item.by_staff && !item.closed_at && <p className="text-muted-foreground">{t('byStaff')}</p>}
                </div>
                <CallLink id={item.call_id} />
                {!item.closed_at && !item.by_staff && closing?.id !== item.id && (
                  <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={() => { setClosing({ id: item.id, result: null }); setError(null); focus(`${COMPLAINT}-result`); }}>{t('close')}</Button>
                )}
              </div>
              {closing?.id === item.id && (
                <form className="space-y-3" aria-label={t('close')} onSubmit={(e) => { e.preventDefault(); if (closing.result) void close(item.id, closing.result); }}>
                  <Choice id={`${COMPLAINT}-result`} label={t('result')} codes={RESULTS} value={closing.result} text={(code) => t(`results.${code}`)} disabled={busy}
                    hint={t('closeHint')} onChange={(result) => setClosing({ id: item.id, result })} />
                  <div className="flex flex-wrap gap-2">
                    <Button type="submit" className={TALL} disabled={busy || !closing.result}>{t('close')}</Button>
                    <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={() => { setClosing(null); focus(COMPLAINTS); }}>{t('cancel')}</Button>
                  </div>
                </form>
              )}
            </div>
          )}
        </Rows>
      </SettingsGroup>
    </div>
  );
}

const CALL = 'voice-call-rules';
const CALL_ERRORS = ['no_number', 'list_busy'] as const;

/**
 * On the page of one call: whether its caller is on the list, putting them there, and a complaint, also when the call has no number. Nothing with the
 * switch off, or when an older app that does not send the two fields answers during a deployment.
 */
export function CallRules({ call, onChanged }: { call: Pick<VoiceCallDetail, 'id' | 'do_not_call' | 'can_complain'>; onChanged: () => void }) {
  const t = useTranslations('Voice.rules.call');
  const tComplaints = useTranslations('Voice.rules.complaints');
  const tLines = useTranslations('Voice.lines');
  const member = useCan('send-messages', 'calls');
  const { busy, send } = useSend(URL);
  const focus = useFocus();
  const [recording, setRecording] = useState(false);
  /** What became of the number, from the answer to the last click, and the call as it was read before that. */
  const [said, setSaid] = useState<{ result: ListedNumber | null; call: object } | null>(null);
  const [error, setError] = useState<(typeof CALL_ERRORS)[number] | General | null>(null);
  // The answer counts until the call was read again; after that the call itself says whether the number is on the list.
  const listed = said?.call === call ? said.result : null;
  const noNumber = said?.result === 'no_number' && (listed !== null || call.do_not_call == null);
  if (call.do_not_call == null && !call.can_complain && !listed) return null;
  const marked = call.do_not_call || listed === 'listed' || listed === 'listed_contact';
  const addable = call.do_not_call === false && !marked && !noNumber && member;
  const done = (result: ListedNumber | null) => { setSaid({ result, call }); setError(null); onChanged(); focus(CALL); };

  async function add() {
    setError(null);
    const answer = await send<{ do_not_call: Exclude<ListedNumber, 'no_number'> }>('POST', '/dnc', { call_id: call.id });
    if (!answer) return;
    if (!answer.body) { setError(refusal(answer, CALL_ERRORS)); focus(`${CALL}-add`); return; }
    toast.success(t('added'));
    done(answer.body.do_not_call);
  }

  return (
    <section id={CALL} aria-label={t('title')} tabIndex={-1} className="space-y-3 text-sm outline-none" data-call-rules={marked ? 'listed' : 'free'}>
      <h2 className="text-headline text-foreground">{t('title')}</h2>
      {marked && <Badge variant="secondary">{t('listed')}</Badge>}
      {marked && said?.result === 'listed_contact' && <p role="status" data-call-listed="listed_contact">{t('listedContact')}</p>}
      {noNumber && <p role="status" data-call-listed="no_number">{t('errors.no_number')}</p>}
      {error && (
        <p role="alert" className="text-destructive" data-rules-error={error}>
          {error === 'no_number' || error === 'list_busy' ? t(`errors.${error}`) : tLines(`problems.${error}`)}
        </p>
      )}
      {addable && !recording && <p className="text-muted-foreground">{t('hint')}</p>}
      {recording ? <ComplaintForm callId={call.id} lists={call.do_not_call != null} onDone={(result) => { setRecording(false); done(result); }} onClose={() => { setRecording(false); focus(CALL); }} /> : (
        <div className="flex flex-wrap gap-2">
          {addable && <Button id={`${CALL}-add`} type="button" variant="outline" className={TALL} disabled={busy} onClick={() => void add()}>{t('add')}</Button>}
          {call.can_complain && <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={() => { setRecording(true); focus(`${COMPLAINT}-kind`); }}>{tComplaints('record')}</Button>}
        </div>
      )}
    </section>
  );
}
