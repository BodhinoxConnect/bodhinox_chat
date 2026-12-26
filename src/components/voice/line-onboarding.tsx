'use client';

// ca3-b, only while VOICE_LINES_ENABLED is on: asking for a phone number and following that, the rent of a number, giving it back, and the
// numbers given back. Everything between the steps is done by our team outside the app. The server checks every change again.
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Loader2, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';

import { SETTINGS_ROW_HAIRLINE, SettingsBlock } from '@/components/settings/settings-row';
import { Badge } from '@/components/ui/badge';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { formatMoney } from '@/lib/format/money';
import { cn } from '@/lib/utils';
import { LINE_REASONS } from '@/lib/voice/config';
import type { VoiceLineRequestInput, VoiceLineRequestView } from '@/lib/voice/line-requests';
import type { VoiceLinesPage as LinesPage, VoiceLineView } from '@/lib/voice/settings';

export const LINES_URL = '/api/voice/lines';
/** The request is in the answer of the route only, not in the type of lib/voice/settings.ts. */
export type VoiceLinesPage = LinesPage & { request?: VoiceLineRequestView | null };
/** Puts a change into the page at once; the page is then read again. */
export type ChangePage = (change: (page: VoiceLinesPage) => VoiceLinesPage) => void;
const same = (page: VoiceLinesPage) => page;
const TALL = 'min-h-11 sm:min-h-9';

type General = 'forbidden' | 'not_found' | 'slow_down' | 'failed';
type Answer<T> = { body: T; status?: undefined } | { body: null; status: number; code?: string };

/** Which sentence a refusal gets. A wrong role and too many clicks come without a code. */
export function refusal<C extends string>({ status, code }: { status: number; code?: string }, codes: readonly C[]): C | General {
  return codes.find((known) => known === code)
    ?? (status === 401 || status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 429 ? 'slow_down' : 'failed');
}

/** One request at a time, also for a second click before the button is grey. Null: one is under way. */
export function useSend(base = LINES_URL) {
  const going = useRef(false);
  const [busy, setBusy] = useState(false);
  async function send<T>(method: string, path: string, body?: object): Promise<Answer<T> | null> {
    if (going.current) return null;
    going.current = true;
    setBusy(true);
    const response = await authFetch(`${base}${path}`, { method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }).catch(() => null);
    const reply = await response?.json().catch(() => null) as (T & { code?: string }) | null;
    going.current = false;
    setBusy(false);
    return response?.ok && reply ? { body: reply } : { body: null, status: response?.status ?? 0, code: reply?.code };
  }
  return { busy, send };
}

/** Moves the focus after the next render: a new object each time, so the same field can take it twice. */
export function useFocus() {
  const [focus, setFocus] = useState<{ id: string } | null>(null);
  useEffect(() => { if (focus) document.getElementById(focus.id)?.focus(); }, [focus]);
  return (id: string) => setFocus({ id });
}

/** Leads to Plan & usage, for those who may open it. */
function PlanLink({ children }: { children: string }) {
  if (!useCan('edit-settings', 'billing')) return null;
  return <Link href="/settings?tab=plan" className="inline-flex min-h-11 items-center font-medium text-primary hover:underline sm:min-h-0">{children}</Link>;
}

const BOX = 'voice-line-request';
const DOCUMENTS = ['gst', 'udyam', 'cin'] as const satisfies readonly VoiceLineRequestInput['document_type'][];
const AREAS = ['any', '022', '080'] as const;
const REQUEST_ERRORS = ['request_open', 'too_many', 'plan_required', 'invalid', 'request_closed'] as const;
type RequestError = (typeof REQUEST_ERRORS)[number] | General;
type RequiredField = 'label' | 'legal_name' | 'sector' | 'ack';
/** Whether the business is in a regulated financial sector. We cannot connect a number for one, and send nothing then. */
const SECTORS = ['no', 'yes'] as const;

/** Asking for a number, or how the request stands. What was typed stays here until it was sent. */
export function LineRequest({ page, onPage }: { page: VoiceLinesPage; onPage: ChangePage }) {
  const t = useTranslations('Voice.lines.request');
  const tLines = useTranslations('Voice.lines');
  const tPlan = useTranslations('Plan');
  const confirm = useConfirm();
  const { formatDate } = useWorkspaceTime();
  const { busy, send } = useSend();
  const focus = useFocus();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ label: '', legal_name: '', document_type: 'gst' as (typeof DOCUMENTS)[number], area: 'any' as (typeof AREAS)[number], sector: '' as '' | (typeof SECTORS)[number], ack: false });
  const [missing, setMissing] = useState<RequiredField | null>(null);
  const [error, setError] = useState<RequestError | null>(null);
  const request = page.request ?? null;
  const waiting = request !== null && request.status !== 'rejected';
  const change = (next: Partial<typeof form>) => { setForm({ ...form, ...next }); setMissing(null); };

  async function ask() {
    const empty = !form.label.trim() ? 'label' : !form.legal_name.trim() ? 'legal_name' : form.sector !== 'no' ? 'sector' : !form.ack ? 'ack' : null;
    setMissing(empty);
    setError(null);
    if (empty) { focus(`${BOX}-${empty}`); return; }
    const answer = await send<{ request: VoiceLineRequestView }>('POST', '/requests', {
      label: form.label.trim(), legal_name: form.legal_name.trim(), document_type: form.document_type, area: form.area === 'any' ? null : form.area, emergency_ack: true, not_regulated: true,
    });
    if (!answer) return;
    if (!answer.body) {
      const code = refusal(answer, REQUEST_ERRORS);
      setError(code);
      onPage(same);
      if (code === 'invalid') focus(`${BOX}-label`);
      return;
    }
    const sent = answer.body.request;
    onPage((old) => ({ ...old, request: sent }));
    setOpen(false);
    setForm({ ...form, label: '', legal_name: '', sector: '', ack: false });
    toast.success(t('sent'));
    focus(BOX);
  }

  async function takeBack(id: string) {
    if (!(await confirm({ title: t('cancelTitle'), body: t('cancelBody'), confirmLabel: t('cancel'), destructive: true }))) return;
    setError(null);
    const answer = await send<{ ok: true }>('DELETE', `/requests/${id}`);
    if (!answer) return;
    if (answer.body) toast.success(t('cancelled'));
    else setError(refusal(answer, REQUEST_ERRORS));
    onPage(answer.body ? (old) => ({ ...old, request: null }) : same);
    focus(BOX);
  }

  const required = (field: RequiredField) => ({
    id: `${BOX}-${field}`, disabled: busy, 'aria-required': true, 'aria-invalid': missing === field || undefined, 'aria-describedby': missing === field ? `${BOX}-${field}-error` : undefined,
  });
  const problem = (field: RequiredField) => missing === field && (
    <p id={`${BOX}-${field}-error`} role="alert" className="text-destructive text-xs">{t(field === 'ack' ? 'ackRequired' : field === 'sector' ? 'sectorRequired' : 'required')}</p>
  );
  const refused = error && (
    <p id={`${BOX}-error`} role="alert" className="text-destructive" data-line-error={error}>
      {REQUEST_ERRORS.some((code) => code === error) ? t(`errors.${error as (typeof REQUEST_ERRORS)[number]}`) : tLines(`problems.${error as General}`)}
      {error === 'plan_required' && <> <PlanLink>{tPlan('lockedCta')}</PlanLink></>}
    </p>
  );
  const why = LINE_REASONS.find((reason) => reason === request?.reason_code);

  return (
    <div id={BOX} role="group" aria-label={t('title')} tabIndex={-1} className={cn(SETTINGS_ROW_HAIRLINE, 'space-y-3 px-4 py-3.5 text-sm outline-none')} data-line-request={request?.stage ?? 'none'}>
      {request && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Bdi className="font-medium">{request.label}</Bdi>
            <Badge variant="secondary">{tLines(`stages.${request.stage}`)}</Badge>
          </div>
          <p>{t(`progress.${request.status}`)}</p>
          {(request.status === 'needs_customer' || request.status === 'rejected') && (
            <p className="flex items-start gap-2" data-line-reason={why ?? 'other'}>
              <TriangleAlert className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden />
              <span>{t(`reasons.${why ?? 'other'}`)}</span>
            </p>
          )}
          {waiting && !request.not_regulated && <p data-line-sector="missing">{t('sectorMissing')}</p>}
          <p className="text-muted-foreground text-xs">
            {t('asked', { date: formatDate(request.created_at, 'date') })} {t('gaveName')} <Bdi>{request.legal_name}</Bdi>
          </p>
        </div>
      )}
      {(waiting || !open) && refused}
      {waiting ? (
        <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={() => void takeBack(request.id)}>{t('cancel')}</Button>
      ) : !open ? (
        <Button type="button" variant="outline" className={TALL} onClick={() => { setOpen(true); setError(null); focus(`${BOX}-label`); }}>{t(request ? 'askAgain' : 'title')}</Button>
      ) : (
        <form className="space-y-3" noValidate onSubmit={(e) => { e.preventDefault(); void ask(); }}>
          <p className="text-muted-foreground">{t('intro')}</p>
          {page.rent_paise != null && <p data-line-price>{t('price', { amount: formatMoney(page.rent_paise, 'INR') })}</p>}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${BOX}-label`}>{t('label')}</Label>
              <Input {...required('label')} className={TALL} value={form.label} maxLength={80} onChange={(e) => change({ label: e.target.value })} />
              {problem('label')}
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${BOX}-legal_name`}>{t('legalName')}</Label>
              <Input {...required('legal_name')} className={TALL} value={form.legal_name} maxLength={200} onChange={(e) => change({ legal_name: e.target.value })} />
              {problem('legal_name')}
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${BOX}-document`}>{t('document')}</Label>
              <Select value={form.document_type} onValueChange={(value) => { if (value) change({ document_type: value }); }}>
                <SelectTrigger id={`${BOX}-document`} className={cn(TALL, 'w-full')} disabled={busy}>
                  <SelectValue>{(value: (typeof DOCUMENTS)[number]) => t(`documents.${value}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>{DOCUMENTS.map((value) => <SelectItem key={value} value={value}>{t(`documents.${value}`)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${BOX}-area`}>{t('area')}</Label>
              <Select value={form.area} onValueChange={(value) => { if (value) change({ area: value }); }}>
                <SelectTrigger id={`${BOX}-area`} className={cn(TALL, 'w-full')} disabled={busy} aria-describedby={`${BOX}-area-hint`}>
                  <SelectValue>{(value: (typeof AREAS)[number]) => t(`areas.${value}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>{AREAS.map((value) => <SelectItem key={value} value={value}>{t(`areas.${value}`)}</SelectItem>)}</SelectContent>
              </Select>
              <p id={`${BOX}-area-hint`} className="text-muted-foreground text-xs">{t('areaHint')}</p>
            </div>
          </div>
          <div className="space-y-1">
            <p id={`${BOX}-sector-question`}>{t('sector')}</p>
            <RadioGroup aria-labelledby={`${BOX}-sector-question`} aria-required disabled={busy} className="flex flex-wrap gap-x-6 gap-y-0"
              aria-invalid={missing === 'sector' || undefined} aria-describedby={missing === 'sector' ? `${BOX}-sector-error` : undefined}
              value={form.sector} onValueChange={(value: (typeof SECTORS)[number]) => change({ sector: value })}>
              {SECTORS.map((value) => (
                <label key={value} className="flex min-h-11 items-center gap-2 sm:min-h-8">
                  <RadioGroupItem id={value === 'no' ? `${BOX}-sector` : undefined} value={value} />{t(`sectors.${value}`)}
                </label>
              ))}
            </RadioGroup>
            {form.sector === 'yes' ? <p role="status" data-line-sector="refused">{t('sectorRefused')}</p> : problem('sector')}
          </div>
          <div className="space-y-1">
            <label className="flex min-h-11 items-start gap-3 py-1 sm:min-h-8">
              <Checkbox {...required('ack')} className="mt-0.5" checked={form.ack} onCheckedChange={(value) => change({ ack: value === true })} />
              <span>{t('ack')}</span>
            </label>
            {problem('ack')}
          </div>
          {refused}
          <div className="flex flex-wrap gap-2">
            {form.sector !== 'yes' && <Button type="submit" className={TALL} disabled={busy} aria-busy={busy || undefined}>{busy && <Loader2 aria-hidden className="size-4 animate-spin" />}{t('send')}</Button>}
            <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={() => { setOpen(false); setMissing(null); setError(null); focus(BOX); }}>{tLines('close')}</Button>
          </div>
        </form>
      )}
    </div>
  );
}

/** Today in India, where the day of the monthly price begins. */
const indiaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

/** The next day rent is taken, or since when it is unpaid. Nothing for a number without rent. */
export function LineRent({ line, rentPaise }: { line: VoiceLineView; rentPaise: number | null | undefined }) {
  const t = useTranslations('Voice.lines.rent');
  const tWallet = useTranslations('Voice.wallet');
  const { formatDate } = useWorkspaceTime();
  if (rentPaise == null || !line.rent_paid_to) return null;
  const unpaid = line.rent_paid_to < indiaToday();
  // Noon, so that the day stays the same day in the time zone of the workspace.
  const text = { date: formatDate(`${line.rent_paid_to}T12:00:00Z`, 'date'), amount: formatMoney(rentPaise, 'INR') };
  return (
    <p className="flex items-start gap-2 text-sm" data-line-rent={unpaid ? 'unpaid' : 'next'}>
      {unpaid && <TriangleAlert className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden />}
      <span>{t(unpaid ? 'unpaid' : 'next', text)}{unpaid && <> <PlanLink>{tWallet('open')}</PlanLink></>}</span>
    </p>
  );
}

const RELEASE_ERRORS = ['last4_mismatch', 'invalid'] as const;
type ReleaseError = (typeof RELEASE_ERRORS)[number] | General;

/** Giving a number back, and taking that back. Only the owner of the workspace may; an admin reads why there is no button. */
export function LineRelease({ line, rent, onLine }: { line: VoiceLineView; rent: boolean; onLine: (line: VoiceLineView | null) => void }) {
  const t = useTranslations('Voice.lines.release');
  const tLines = useTranslations('Voice.lines');
  const { formatDate } = useWorkspaceTime();
  const owner = useCan('transfer-ownership');
  const { busy, send } = useSend();
  const focus = useFocus();
  const [open, setOpen] = useState(false);
  const [last4, setLast4] = useState('');
  const [error, setError] = useState<ReleaseError | null>(null);
  const id = `voice-line-${line.id}-release`;
  const asked = line.release_requested_at;

  async function submit(body: { last4: string } | { cancel: true }) {
    setError(null);
    const answer = await send<{ line: VoiceLineView }>('POST', `/${line.id}/release`, body);
    if (!answer) return;
    onLine(answer.body?.line ?? null);
    if (!answer.body) {
      setError(refusal(answer, RELEASE_ERRORS));
      focus('last4' in body ? `${id}-last4` : id);
      return;
    }
    setOpen(false);
    setLast4('');
    toast.success(t('last4' in body ? 'sent' : 'kept'));
    focus(id);
  }

  const problem = error && (
    <p id={`${id}-error`} role="alert" className="text-destructive text-xs" data-line-error={error}>
      {error === 'last4_mismatch' || error === 'invalid' ? t('last4_mismatch') : tLines(`problems.${error}`)}
    </p>
  );
  return (
    <div id={id} role="group" aria-label={t('title')} tabIndex={-1} className="space-y-3 text-sm outline-none" data-line-release={asked ? 'asked' : 'none'}>
      {asked ? (
        <>
          <p>{t('asked', { date: formatDate(asked, 'date') })}{rent && ` ${t('rent')}`}</p>
          {owner ? <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={() => void submit({ cancel: true })}>{t('keep')}</Button>
            : <p className="text-muted-foreground">{t('ownerOnlyKeep')}</p>}
          {problem}
        </>
      ) : !owner ? <p className="text-muted-foreground">{t('ownerOnly')}</p>
        : !open ? (
          <Button type="button" variant="outline" className={cn(TALL, 'text-destructive')} onClick={() => { setOpen(true); focus(`${id}-last4`); }}>{t('title')}</Button>
        ) : (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void submit({ last4 }); }}>
            <p>{t('warning')}{rent && ` ${t('rent')}`}</p>
            <div className="space-y-1">
              <Label htmlFor={`${id}-last4`}>{t('last4')}</Label>
              <Input id={`${id}-last4`} className={cn(TALL, 'w-32')} dir="ltr" inputMode="numeric" autoComplete="off" maxLength={4} value={last4} disabled={busy}
                aria-invalid={error !== null || undefined} aria-describedby={error ? `${id}-error` : undefined} onChange={(e) => { setLast4(e.target.value); setError(null); }} />
              {problem}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="destructive" className={TALL} disabled={busy || !/^[0-9]{4}$/.test(last4)}>{t('confirm')}</Button>
              <Button type="button" variant="outline" className={TALL} disabled={busy} onClick={() => { setOpen(false); setLast4(''); setError(null); focus(id); }}>{tLines('close')}</Button>
            </div>
          </form>
        )}
    </div>
  );
}

/** The numbers the workspace gave back, and what holds for every number. */
export function LinesEnd({ page }: { page: VoiceLinesPage }) {
  const t = useTranslations('Voice.lines');
  return (
    <>
      {!!page.former_lines?.length && (
        <SettingsBlock>
          <h4 className="text-sm font-medium">{t('former')}</h4>
          <ul className="mt-2 space-y-2">
            {page.former_lines.map((line) => (
              <li key={line.id} className="flex flex-wrap items-center gap-2 text-sm" data-former-line={line.stage}>
                <Ltr className="tabular-nums">{`+${line.phone_number}`}</Ltr>
                <Bdi className="text-muted-foreground min-w-0 [overflow-wrap:anywhere]">{line.label}</Bdi>
                <Badge variant="secondary">{t(`stages.${line.stage}`)}</Badge>
              </li>
            ))}
          </ul>
        </SettingsBlock>
      )}
      <SettingsBlock className="text-muted-foreground space-y-1 text-xs">
        <p>{t('notEmergency')}</p>
        {page.rent_paise != null && <p data-line-rent-rules>{t('rent.rules')}</p>}
      </SettingsBlock>
    </>
  );
}
