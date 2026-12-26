'use client';

// Voice health › Lines (ca3-b): requests for phone numbers with their steps, and the lines of every workspace (GET and POST
// /api/platform/voice/lines; permission 'voice_lines'). Super admins also record and withdraw a line's declaration for outgoing calls
// (POST .../declaration; 'voice_declaration'). The app only reads from the phone company: staff do the work in its console, and link the
// two ids here. Every change needs a reason, is in both audit trails, and is sent once. The label and the legal name were typed by a customer.
// Of a phone number only the last 4 digits.

import { useRef, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DatePicker } from '@/components/ui/date-picker';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { stripBidi } from '@/lib/ui/bidi';
import { VOICE_LINE_REASONS, type PlatformVoiceLine, type PlatformVoiceLineRequest, type PlatformVoiceLines, type PlatformVoiceProvider,
  type VoiceLineStaffStep } from '@/types/platform';
import { indiaDay } from '../../_components/console-model';
import { CardSkeleton, ConsoleDate, ConsoleError, ConsoleSection, ConsoleTable, Facts, keyLabel, StatusMessage, StatusPill, Td, Th, Tr, type Tone } from '../../_components/console-ui';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { usePlatformCan } from '../../_components/platform-role';
import { VOICE_REASON_MIN, VoiceReasonField } from '../../_components/voice-money';

const PATH = '/api/platform/voice/lines';
/** What crm_platform_voice_lines answers at most. */
const LINES_SHOWN = 500;
const ERRORS = ['invalid', 'reason_required', 'rate_limited', 'unknown_account', 'unknown_voice_line_request', 'invalid_voice_line_request',
  'voice_line_request_move', 'invalid_provider_id', 'provider_id_in_use', 'unknown_voice_line', 'invalid_voice_declaration', 'voice_declaration_exists',
  'unknown_voice_declaration', 'try_again'] as const;
const REQUEST_TONE: Record<PlatformVoiceLineRequest['status'], Tone> = { submitted: 'amber', checking: 'blue', needs_customer: 'amber', approved: 'green',
  connected: 'green', rejected: 'red', cancelled: 'neutral' };
const KYC_TONE: Record<PlatformVoiceProvider['kycStatus'], Tone> = { unknown: 'neutral', draft: 'neutral', submitted: 'blue', accepted: 'green', rejected: 'red',
  suspended: 'red', expired: 'red' };
const LINE_TONE: Record<PlatformVoiceLine['status'], Tone> = { pending: 'neutral', active: 'green', paused: 'amber' };

/** legalName: only a request has it. */
type Workspace = Pick<PlatformVoiceLine, 'accountId' | 'accountName' | 'provider'> & { legalName?: string };
export type LineAction = { action: VoiceLineStaffStep; request: PlatformVoiceLineRequest } | { action: 'link'; workspace: Workspace }
  | { action: 'declare' | 'withdraw'; line: PlatformVoiceLine };

/** The steps staff may take from here; the database refuses every other one. In needs_customer the reason can still be chosen or changed. */
export const STEPS: Record<PlatformVoiceLineRequest['status'], readonly VoiceLineStaffStep[]> = { submitted: ['checking', 'rejected'],
  checking: ['needs_customer', 'rejected'], needs_customer: ['checking', 'needs_customer', 'rejected'], approved: ['rejected'], connected: [], rejected: [], cancelled: [] };

export function LinesSection() {
  const t = useTranslations('Platform.voice.lines');
  const { data, error, retry, refresh } = usePlatformData<PlatformVoiceLines>(PATH);
  const results = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<LineAction | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <div className="flex min-w-0 flex-col gap-6" data-testid="voice-lines">
      {/* Always there, so that a screen reader hears the result; the focus comes here after a change. */}
      <div ref={results} role="status" tabIndex={-1} className="scroll-mt-20 rounded-control" data-testid="voice-lines-result">
        {message && <p className="text-callout text-foreground bg-card-2 border-border rounded-control border px-3 py-2">{message}</p>}
      </div>
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />
        : !data ? <CardSkeleton count={3} lines={4} />
          : <LinesView data={data} onAction={(action) => { setMessage(null); setOpen(action); }} />}
      {open && (
        <LineDialog action={open} results={results}
          onClose={(result) => {
            setOpen(null);
            if (result.message) setMessage(result.message);
            // Also after a failed try that was then closed: someone else may have been faster, or the answer was lost.
            if (result.sent) void refresh().catch(retry);
          }} />
      )}
    </div>
  );
}

export function LinesView({ data, onAction }: { data: PlatformVoiceLines; onAction: (action: LineAction) => void }) {
  const t = useTranslations('Platform.voice.lines');
  const canBilling = usePlatformCan('billing');
  const reasonText = useReasonText();
  const open = data.requests.filter((request) => !request.closedAt), closed = data.requests.filter((request) => request.closedAt);
  return (
    <>
      {!data.linesOn && (
        <p data-testid="voice-lines-off" className="text-callout flex gap-2.5 rounded-control border border-amber-500/30 bg-amber-500/8 px-3 py-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          {t('switchedOff')}
        </p>
      )}
      <p className="text-footnote text-muted-foreground">
        {t('items')} {canBilling && <Link href="/platform/billing" className="text-foreground font-medium hover:underline">{t('itemsLink')}</Link>}
      </p>

      <section className="flex flex-col gap-3" aria-labelledby="voice-line-requests">
        <h2 id="voice-line-requests" className="text-title-3 text-foreground">{t('requests')}</h2>
        {open.length === 0 ? <ConsoleSection><p className="text-callout text-muted-foreground">{t('noRequests')}</p></ConsoleSection>
          : <ul className="flex flex-col gap-3">{open.map((request) => <RequestCard key={request.id} request={request} onAction={onAction} />)}</ul>}
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="voice-line-list">
        <h2 id="voice-line-list" className="text-title-3 text-foreground">{t('lines')}</h2>
        {data.lines.length === 0 ? <ConsoleSection><p className="text-callout text-muted-foreground">{t('noLines')}</p></ConsoleSection>
          : <ul className="flex flex-col gap-3">{data.lines.map((line) => <LineCard key={line.id} line={line} onAction={onAction} />)}</ul>}
        {data.lines.length >= LINES_SHOWN && <p className="text-footnote text-muted-foreground">{t('truncated', { count: data.lines.length })}</p>}
      </section>

      {closed.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="voice-line-closed">
          <h2 id="voice-line-closed" className="text-title-3 text-foreground">{t('closed')}</h2>
          <ConsoleTable label={t('closed')} testId="voice-lines-closed">
            <thead><tr><Th>{t('columns.workspace')}</Th><Th>{t('columns.label')}</Th><Th>{t('columns.state')}</Th><Th>{t('columns.closed')}</Th><Th>{t('labels.subaccount')}</Th></tr></thead>
            <tbody>
              {closed.map((request) => (
                <Tr key={request.id}>
                  <Td><WorkspaceLink of={request} /></Td>
                  <Td><Bdi className="break-words">{request.label}</Bdi></Td>
                  <Td>
                    <span className="flex flex-col gap-0.5">
                      <StatusPill tone={REQUEST_TONE[request.status]}>{t(`status.${request.status}`)}</StatusPill>
                      {request.reasonCode && <span className="text-muted-foreground text-xs">{reasonText(request.reasonCode)}</span>}
                    </span>
                  </Td>
                  <Td className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={request.closedAt} /></Td>
                  <Td>
                    {/* The only way to undo a wrong link of a workspace that has no open request and no line: its ids stay taken until then. */}
                    {request.provider ? (
                      <span className="flex flex-col items-start gap-1.5">
                        <Code>{request.provider.subaccountId}</Code>
                        <Button type="button" size="sm" variant="outline" aria-label={buttonName(t('actions.changeLink'), request.accountName, request.label)}
                          onClick={() => onAction({ action: 'link', workspace: request })}>{t('actions.changeLink')}</Button>
                      </span>
                    ) : <span className="text-muted-foreground">{t('notLinked')}</span>}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </ConsoleTable>
        </section>
      )}
    </>
  );
}

/** The same button stands on many cards: what a screen reader hears says which one it is. The visible words come first. */
export const buttonName = (text: string, ...about: string[]) => stripBidi(`${text}: ${about.join(', ')}`);

/** Words for a reason code; a code this page does not know yet is shown as it is. */
function useReasonText() {
  const t = useTranslations('Platform.voice.lines');
  return (code: string) => (t.has(`reasons.${code}`) ? t(`reasons.${code}`) : keyLabel(code));
}

const CARD = 'rounded-group border-border bg-card flex min-w-0 flex-col gap-4 border p-4 sm:p-5';
const Code = ({ children }: { children: string }) => <Ltr className="font-mono text-xs break-all">{children}</Ltr>;
export const WorkspaceLink = ({ of }: { of: Pick<Workspace, 'accountId' | 'accountName'> }) => (
  <Link href={`/platform/tenants/${of.accountId}`} className="text-foreground font-medium break-words hover:underline"><Bdi>{of.accountName}</Bdi></Link>);

/** What we know of the workspace at the phone company, as pairs for Facts. */
function useProviderFacts() {
  const t = useTranslations('Platform.voice');
  return (provider: PlatformVoiceProvider | null): [React.ReactNode, React.ReactNode][] => {
    if (!provider) return [[t('lines.labels.subaccount'), t('lines.notLinked')]];
    const { lastError } = provider;
    return [
      [t('lines.labels.subaccount'), <Code key="s">{provider.subaccountId}</Code>],
      [t('lines.labels.application'), provider.complianceId ? <Code key="a">{provider.complianceId}</Code> : t('lines.noApplication')],
      [t('lines.labels.kyc'), <StatusPill key="k" tone={KYC_TONE[provider.kycStatus]}>{t(`lines.kyc.${provider.kycStatus}`)}</StatusPill>],
      [t('lines.labels.checked'), provider.checkedAt ? <ConsoleDate key="c" value={provider.checkedAt} time /> : t('lines.never')],
      [t('lines.labels.lastError'), lastError ? <span key="e" className="text-destructive">{t.has(`errors.${lastError}`) ? t(`errors.${lastError}`) : keyLabel(lastError)}</span> : t('lines.none')],
    ];
  };
}

function RequestCard({ request, onAction }: { request: PlatformVoiceLineRequest; onAction: (action: LineAction) => void }) {
  const t = useTranslations('Platform.voice.lines');
  const reasonText = useReasonText();
  const providerFacts = useProviderFacts();
  const { status, provider } = request;
  const reasonMissing = status === 'needs_customer' && !request.reasonCode;
  // The request's own state can be behind what Plivo says now: a number is rented only for an application that is accepted.
  const kyc = provider?.kycStatus;
  const next = status !== 'checking' && status !== 'approved' ? status : !provider?.complianceId ? 'checkingNotLinked'
    : status === 'approved' ? (kyc === 'accepted' ? status : 'notAccepted')
      : kyc === 'draft' || kyc === 'suspended' || kyc === 'expired' || provider.lastError === 'not_found' ? 'notAccepted' : status;
  const stepText = (step: VoiceLineStaffStep) =>
    t(`actions.${status !== 'needs_customer' ? step : step === 'checking' ? 'recheck' : step === 'needs_customer' ? 'setReason' : step}`);
  const linkText = t(provider ? 'actions.changeLink' : 'actions.link');
  return (
    <li className={CARD} data-testid="voice-line-request">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <StatusPill tone={REQUEST_TONE[status]}>{t(`status.${status}`)}</StatusPill>
        <WorkspaceLink of={request} />
        <Bdi className="text-callout text-muted-foreground min-w-0 break-words">{request.label}</Bdi>
      </div>
      <p className="text-callout text-foreground" data-testid="voice-line-next">{t(`next.${next}`)}</p>
      {reasonMissing && <p className="text-callout text-amber-700 dark:text-amber-300">{t('reasonMissing')}</p>}
      <Facts columns={3} items={[
        [t('labels.legalName'), <Bdi key="n">{request.legalName}</Bdi>],
        [t('labels.document'), t(`documents.${request.documentType}`)],
        [t('labels.area'), request.area ? t(`areas.${request.area}`) : t('anyArea')],
        [t('labels.asked'), <ConsoleDate key="d" value={request.createdAt} time />],
        !!request.reasonCode && [t('labels.reason'), reasonText(request.reasonCode)],
        ...providerFacts(provider),
      ]} />
      <div className="border-border flex flex-wrap gap-2 border-t pt-3">
        {STEPS[status].map((step) => (
          <Button key={step} type="button" variant={step === 'rejected' ? 'destructive' : step === 'checking' || reasonMissing ? 'default' : 'outline'}
            aria-label={buttonName(stepText(step), request.accountName, request.label)} onClick={() => onAction({ action: step, request })}>
            {stepText(step)}
          </Button>
        ))}
        <Button type="button" variant="outline" aria-label={buttonName(linkText, request.accountName, request.label)} onClick={() => onAction({ action: 'link', workspace: request })}>{linkText}</Button>
      </div>
    </li>
  );
}

function LineCard({ line, onAction }: { line: PlatformVoiceLine; onAction: (action: LineAction) => void }) {
  const t = useTranslations('Platform.voice.lines');
  const canDeclare = usePlatformCan('voice_declaration');
  const providerFacts = useProviderFacts();
  const { declaration, provider } = line;
  const linkText = t(provider ? 'actions.changeLink' : 'actions.link');
  const name = (text: string) => buttonName(text, line.accountName, t('numberEnds', { digits: line.last4 }));
  return (
    <li className={CARD} data-testid="voice-line">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {line.deletedAt ? <StatusPill tone="amber">{t('removed')}</StatusPill> : <StatusPill tone={LINE_TONE[line.status]}>{t(`lineStatus.${line.status}`)}</StatusPill>}
        <WorkspaceLink of={line} />
        <Bdi className="text-callout text-muted-foreground min-w-0 break-words">{line.label}</Bdi>
      </div>
      {line.releaseRequestedAt && (
        <p className="text-callout text-amber-700 dark:text-amber-300">{t('releaseAsked')} (<ConsoleDate value={line.releaseRequestedAt} time />)</p>
      )}
      <Facts columns={3} items={[
        [t('labels.number'), t('numberEnds', { digits: line.last4 })],
        [t('labels.fallback'), t(`fallback.${line.fallback === 'forward' && !line.forwardAllowed ? 'forwardNotTested' : line.fallback}`)],
        // A day without a time: noon keeps it the same day in every time zone of the reader.
        [t('labels.nextRent'), line.rentPaidTo && !line.deletedAt ? <ConsoleDate key="r" value={`${line.rentPaidTo}T12:00:00`} /> : t('noRent')],
        [t('labels.created'), <ConsoleDate key="d" value={line.createdAt} />],
        [t('labels.declaration'), declaration ? (
          <span key="l">{t('declared')} <ConsoleDate value={`${declaration.declaredOn}T12:00:00`} />, <Bdi>{declaration.reference}</Bdi>, <Ltr>{declaration.recordedByEmail}</Ltr></span>
        ) : t('notDeclared')],
        ...providerFacts(provider),
      ]} />
      <div className="border-border flex flex-wrap gap-2 border-t pt-3">
        <Button type="button" variant="outline" aria-label={name(linkText)} onClick={() => onAction({ action: 'link', workspace: line })}>{linkText}</Button>
        {canDeclare && (declaration ? <Button type="button" variant="destructive" aria-label={name(t('actions.withdraw'))} onClick={() => onAction({ action: 'withdraw', line })}>{t('actions.withdraw')}</Button>
          // A removed line can only lose its declaration.
          : !line.deletedAt && <Button type="button" variant="outline" aria-label={name(t('actions.declare'))} onClick={() => onAction({ action: 'declare', line })}>{t('actions.declare')}</Button>)}
      </div>
    </li>
  );
}

export interface LineFields { code: string; subaccount: string; application: string; day: string; reference: string; reason: string }

/** Where a change goes and what the server is sent. */
export function lineRequest(action: LineAction, fields: LineFields): { path: string; body: Record<string, unknown> } {
  const reason = fields.reason.trim();
  if (action.action === 'link')
    return { path: PATH, body: { action: 'link', accountId: action.workspace.accountId, subaccountId: fields.subaccount.trim() || null,
      complianceId: fields.application.trim() || null, reason } };
  if (action.action === 'declare')
    return { path: `${PATH}/declaration`, body: { action: 'declare', lineId: action.line.id, declaredOn: fields.day, reference: fields.reference.trim(), reason } };
  if ('line' in action) return { path: `${PATH}/declaration`, body: { action: 'withdraw', lineId: action.line.id, reason } };
  return { path: PATH, body: { action: 'request', requestId: action.request.id, status: action.action, reasonCode: action.action === 'checking' ? null : fields.code, reason } };
}

/** The server decides; this only keeps a form that would be refused from being sent. */
function filledIn(action: LineAction, fields: LineFields): boolean {
  if (fields.reason.trim().length < VOICE_REASON_MIN) return false;
  if (action.action === 'needs_customer' || action.action === 'rejected') return !!fields.code;
  if (action.action === 'declare') return !!fields.day && !!fields.reference.trim();
  if (action.action !== 'link') return true;
  const now = action.workspace.provider, sub = fields.subaccount.trim(), application = fields.application.trim();
  return (sub !== '' || application === '') && (sub !== (now?.subaccountId ?? '') || application !== (now?.complianceId ?? ''));
}

export function LineDialog({ action, results, onClose }: {
  action: LineAction; results: React.RefObject<HTMLElement | null>; onClose: (result: { sent: boolean; message?: string }) => void;
}) {
  const t = useTranslations('Platform.voice.lines');
  const errorText = useErrorText();
  const provider = 'workspace' in action ? action.workspace.provider : null;
  const [fields, setFields] = useState<LineFields>({ code: '', subaccount: provider?.subaccountId ?? '', application: provider?.complianceId ?? '', day: '', reference: '',
    reason: '' });
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks before the page is drawn again send one request.
  const sending = useRef(false);
  const saved = useRef(false);
  const kind = action.action;
  const undo = !fields.subaccount.trim();
  const ids = [fields.subaccount.trim(), fields.application.trim()].filter(Boolean).join(', ');
  // An id that is already there is replaced or taken away; only adding the missing application is not a change of the link.
  const replaces = !!provider && (fields.subaccount.trim() !== provider.subaccountId || (!!provider.complianceId && fields.application.trim() !== provider.complianceId));
  // The link belongs to the workspace, not to the one request or line it was opened from.
  const about = 'request' in action ? action.request : 'line' in action ? action.line : { accountName: action.workspace.accountName, label: null };

  async function send() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setSent(true);
    setError(null);
    // After a link: what is linked now, because the page may have shown an older one.
    const done = kind !== 'link' ? t(`saved.${kind}`) : undo ? t('saved.undo') : t('saved.link', { ids });
    try {
      const { path, body } = lineRequest(action, fields);
      const answer = await platformApi<{ changed?: boolean }>(path, { body });
      saved.current = true;
      onClose({ sent: true, message: answer.changed === false ? t('unchanged') : done });
    } catch (e) {
      setError(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
      setBusy(false);
      sending.current = false;
    }
  }

  return (
    <>
      <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose({ sent }); }}>
        {/* After a change to the result; else to the button that opened the form. */}
        <DialogContent className="sm:max-w-lg" finalFocus={() => (saved.current && results.current) || true}>
          <form onSubmit={(event) => { event.preventDefault(); if (replaces) setAsking(true); else void send(); }} className="flex flex-col gap-5">
            <DialogHeader>
              <DialogTitle>{t(`dialogs.${kind}.title`)}</DialogTitle>
              <DialogDescription>{t(`dialogs.${kind}.help`)}</DialogDescription>
              <p className="text-callout text-foreground font-medium break-words" data-testid="voice-line-about">
                <Bdi>{about.accountName}</Bdi>{about.label && <>, <Bdi>{about.label}</Bdi></>}{'line' in action && <>, {t('numberEnds', { digits: action.line.last4 })}</>}
              </p>
              {kind === 'link' && 'workspace' in action && action.workspace.legalName && (
                <p className="text-callout text-muted-foreground break-words">{t('labels.legalName')}: <Bdi>{action.workspace.legalName}</Bdi></p>
              )}
              {kind === 'rejected' && 'request' in action && action.request.status === 'approved' && (
                <p className="text-callout text-amber-700 dark:text-amber-300">{t('rejectApproved')}</p>
              )}
            </DialogHeader>
            <LineFieldset action={action} fields={fields} onChange={(change) => setFields({ ...fields, ...change })} />
            {error && <StatusMessage tone="error">{error}</StatusMessage>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => onClose({ sent })}>{t('cancel')}</Button>
              <Button type="submit" variant={kind === 'rejected' || kind === 'withdraw' ? 'destructive' : 'default'} disabled={busy || !filledIn(action, fields)}>
                {t(`dialogs.${kind}.confirm`)}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={asking} onOpenChange={setAsking} destructive title={t(undo ? 'confirmLink.undoTitle' : 'confirmLink.title')}
        body={(
          <div className="flex flex-col gap-2">
            <p className="text-foreground font-medium"><Bdi>{about.accountName}</Bdi></p>
            <p>{t(undo ? 'confirmLink.undoBody' : 'confirmLink.body')}</p>
            <p>{t('confirmLink.old')}: <Code>{[provider?.subaccountId, provider?.complianceId].filter(Boolean).join(', ')}</Code></p>
            {!undo && <p>{t('confirmLink.new')}: <Code>{ids}</Code></p>}
          </div>
        )}
        confirmLabel={t(undo ? 'confirmLink.undo' : 'confirmLink.confirm')} onConfirm={send} />
    </>
  );
}

export function LineFieldset({ action, fields, onChange }: { action: LineAction; fields: LineFields; onChange: (change: Partial<LineFields>) => void }) {
  const t = useTranslations('Platform.voice.lines');
  const [today] = useState(() => indiaDay(Date.now()));
  const id = (key: string, label: string, max: number) => (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={`voice-line-${key}`}>{label}</Label>
      <Input id={`voice-line-${key}`} dir={key === 'reference' ? 'auto' : 'ltr'} autoComplete="off" spellCheck={false} maxLength={max} value={fields[key as keyof LineFields]}
        onChange={(event) => onChange({ [key]: event.target.value })} />
    </div>
  );
  return (
    <>
      {(action.action === 'needs_customer' || action.action === 'rejected') && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor="voice-line-code">{t('fields.reasonCode')}</Label>
          <Select value={fields.code} onValueChange={(code) => { if (code) onChange({ code }); }}>
            <SelectTrigger id="voice-line-code" className="min-h-11 w-full sm:min-h-9">
              <SelectValue>{(code: string | null) => (code ? t(`reasons.${code}`) : t('fields.choose'))}</SelectValue>
            </SelectTrigger>
            <SelectContent>{VOICE_LINE_REASONS.map((code) => <SelectItem key={code} value={code}>{t(`reasons.${code}`)}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      )}
      {action.action === 'link' && <>{id('subaccount', t('fields.subaccount'), 40)}{id('application', t('fields.application'), 64)}</>}
      {action.action === 'declare' && (
        <>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="voice-line-day">{t('fields.declaredOn')}</Label>
            <DatePicker id="voice-line-day" label={t('fields.declaredOn')} placeholder={t('fields.chooseDay')} value={fields.day} onChange={(day) => onChange({ day })} max={today} variant="field" />
          </div>
          {id('reference', t('fields.reference'), 120)}
        </>
      )}
      <VoiceReasonField id="voice-line-reason" value={fields.reason} onChange={(reason) => onChange({ reason })} />
    </>
  );
}
