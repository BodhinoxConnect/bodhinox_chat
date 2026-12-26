'use client';

// Voice health › Complaints (ca3-d1): complaints about AI phone calls of every workspace (GET and POST /api/platform/voice/complaints, POST
// .../[id]/close). Permission 'health' reads; 'voice_lines' writes one down, closes one, and takes a number off a workspace's do-not-call list.
// Codes and dates only. A phone number is typed here and never comes back from the server. Sending twice makes two complaints, so a form is
// sent once, and an answer that was lost says to look at the list first.

import { Fragment, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useNow, useTranslations } from 'next-intl';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { ChoiceList, ChoiceRow } from '@/components/ui/choice-list';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { TablePagination } from '@/components/ui/table-pagination';
import { VOICE_COMPLAINT_KINDS, VOICE_COMPLAINT_RESULTS, VOICE_COMPLAINT_SOURCES, type PlatformTenantRow, type PlatformVoiceComplaint,
  type PlatformVoiceComplaints } from '@/types/platform';
import { ConsoleDate, ConsoleError, ConsoleSection, ConsoleTable, DetailsRow, StatusMessage, StatusPill, TableSkeleton, Td, Th, Tr, widestHide,
  type DetailItem } from '../../_components/console-ui';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { usePlatformCan } from '../../_components/platform-role';
import { VOICE_REASON_MIN, VoiceReasonField } from '../../_components/voice-money';
import { buttonName, WorkspaceLink } from './lines-section';

const PATH = '/api/platform/voice/complaints';
const DAY_MS = 86_400_000;
const FOUND_SHOWN = 10;
const ERRORS = ['invalid', 'reason_required', 'reason_has_number', 'invalid_phone', 'unknown_account', 'unknown_voice_complaint', 'voice_complaint_closed',
  'try_again', 'rate_limited', 'mfa_step_up_required'] as const;

type Workspace = Pick<PlatformVoiceComplaint, 'accountId' | 'accountName'>;
export type ComplaintAction = { action: 'record' | 'allow_number' } | { action: 'close'; complaint: PlatformVoiceComplaint };

export function ComplaintsSection() {
  const t = useTranslations('Platform.voice.complaints');
  const canWrite = usePlatformCan('voice_lines');
  const [page, setPage] = useState(0);
  const { data, error, retry, refresh } = usePlatformData<PlatformVoiceComplaints>(`${PATH}?page=${page}`);
  const results = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [open, setOpen] = useState<ComplaintAction | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const start = (action: ComplaintAction) => { setMessage(null); setOpen(action); };
  return (
    <section className="flex min-w-0 flex-col gap-4" aria-labelledby="voice-complaints" data-testid="voice-complaints">
      {/* Always there, so that a screen reader hears the result; the focus comes here after a change. */}
      <div ref={results} role="status" tabIndex={-1} className="scroll-mt-20 rounded-control" data-testid="voice-complaints-result">
        {message && <p className="text-callout text-foreground bg-card-2 border-border rounded-control border px-3 py-2">{message}</p>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 ref={heading} id="voice-complaints" tabIndex={-1} className="text-title-3 text-foreground scroll-mt-20">{t('title')}</h2>
        {canWrite && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={() => start({ action: 'record' })}>{t('actions.record')}</Button>
            <Button type="button" variant="outline" onClick={() => start({ action: 'allow_number' })}>{t('actions.allow_number')}</Button>
          </div>
        )}
      </div>
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />
        : !data ? <TableSkeleton columns={4} rows={5} />
          : <ComplaintsView data={data} onAction={start} onPage={(next) => { setPage(next); heading.current?.focus(); }} />}
      {open && (
        <ComplaintDialog action={open} results={results}
          onClose={(result) => {
            setOpen(null);
            if (result.message) setMessage(result.message);
            // Also after a failed try that was then closed: someone else may have been faster, or the answer was lost.
            if (result.sent) void refresh().catch(retry);
          }} />
      )}
    </section>
  );
}

export function ComplaintsView({ data, onAction, onPage }: { data: PlatformVoiceComplaints; onAction: (action: ComplaintAction) => void; onPage: (page: number) => void }) {
  const t = useTranslations('Platform.voice.complaints');
  const canWrite = usePlatformCan('voice_lines');
  const now = useNow({ updateInterval: 60_000 });
  const { items, page, pageSize, total } = data;
  return (
    <>
      {!data.linesOn && (
        <p data-testid="voice-complaints-off" className="text-callout flex gap-2.5 rounded-control border border-amber-500/30 bg-amber-500/8 px-3 py-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          {t('switchedOff')}
        </p>
      )}
      {total === 0 ? <ConsoleSection><p className="text-callout text-muted-foreground">{t('empty')}</p></ConsoleSection> : (
        <div className="flex min-w-0 flex-col">
          <ConsoleTable label={t('title')} testId="voice-complaints-table">
            <thead>
              <tr>
                <Th>{t('columns.workspace')}</Th><Th hide="lg">{t('columns.kind')}</Th><Th hide="3xl">{t('columns.source')}</Th><Th hide="2xl">{t('columns.received')}</Th>
                <Th>{t('columns.state')}</Th>
              </tr>
            </thead>
            <tbody>
              {items.map((complaint) => {
                const { closedAt, result } = complaint;
                const kind = t(`kinds.${complaint.kind}`);
                const from = (
                  <span className="flex flex-col gap-0.5">
                    {t(`sources.${complaint.source}`)}
                    <span className="text-muted-foreground text-xs">{t(complaint.byStaff ? 'byStaff' : 'byWorkspace')}{complaint.hasCall && `, ${t('hasCall')}`}</span>
                  </span>
                );
                const received = (
                  <span className="flex flex-col gap-0.5">
                    <ConsoleDate value={complaint.createdAt} />
                    {!closedAt && (
                      <span className="text-muted-foreground text-xs">{t('age', { count: Math.max(0, Math.floor((now.getTime() - Date.parse(complaint.createdAt)) / DAY_MS)) })}</span>
                    )}
                  </span>
                );
                const details: DetailItem[] = [[t('columns.kind'), kind, 'lg'], [t('columns.received'), received, '2xl'], [t('columns.source'), from, '3xl']];
                return (
                  <Fragment key={complaint.id}>
                    <Tr joined={widestHide(details)} testId="voice-complaint-row">
                      <Td><WorkspaceLink of={complaint} /></Td>
                      <Td hide="lg">{kind}</Td>
                      <Td hide="3xl">{from}</Td>
                      <Td hide="2xl" className="whitespace-nowrap">{received}</Td>
                      <Td>
                        <span className="flex flex-col items-start gap-1.5">
                          <StatusPill tone={closedAt ? 'neutral' : 'amber'}>{t(closedAt ? 'closed' : 'open')}</StatusPill>
                          {closedAt && <span className="text-muted-foreground text-xs">{result && <>{t(`results.${result}`)}, </>}<ConsoleDate value={closedAt} /></span>}
                          {!closedAt && canWrite && (
                            <Button type="button" size="sm" variant="outline" aria-label={buttonName(t('actions.close'), complaint.accountName, kind)}
                              onClick={() => onAction({ action: 'close', complaint })}>{t('actions.close')}</Button>
                          )}
                        </span>
                      </Td>
                    </Tr>
                    <DetailsRow colSpan={5} items={details} />
                  </Fragment>
                );
              })}
            </tbody>
          </ConsoleTable>
          <TablePagination page={page} totalPages={Math.ceil(total / pageSize)} onPageChange={onPage}
            summary={t('shown', { from: Math.min(page * pageSize + 1, total), to: Math.min(page * pageSize + items.length, total), total })}
            labels={{ nav: t('pages.nav'), previous: t('pages.previous'), next: t('pages.next'), page: (n) => t('pages.page', { page: n }) }} />
        </div>
      )}
    </>
  );
}

export interface ComplaintFields { workspace: Workspace | null; kind: string; source: string; phone: string; result: string; reason: string }

/** Where a change goes and what the server is sent. */
function complaintRequest(action: ComplaintAction, fields: ComplaintFields): { path: string; body: Record<string, unknown> } {
  const reason = fields.reason.trim(), phone = fields.phone.trim(), accountId = fields.workspace?.accountId;
  if (action.action === 'close')
    return { path: `${PATH}/${action.complaint.id}/close`, body: { accountId: action.complaint.accountId, result: fields.result, reason } };
  if (action.action === 'allow_number') return { path: PATH, body: { action: 'allow_number', accountId, phone, reason } };
  return { path: PATH, body: { action: 'record', accountId, kind: fields.kind, source: fields.source, phone: phone || null, reason } };
}

/** The server decides; this only keeps a form that would be refused from being sent. */
function filledIn(action: ComplaintAction, fields: ComplaintFields): boolean {
  if (fields.reason.trim().length < VOICE_REASON_MIN) return false;
  if (action.action === 'close') return !!fields.result;
  return !!fields.workspace && (action.action === 'record' ? !!fields.kind && !!fields.source : !!fields.phone.trim());
}

export function ComplaintDialog({ action, results, onClose }: {
  action: ComplaintAction; results: React.RefObject<HTMLElement | null>; onClose: (result: { sent: boolean; message?: string }) => void;
}) {
  const t = useTranslations('Platform.voice.complaints');
  const errorText = useErrorText();
  const [fields, setFields] = useState<ComplaintFields>({ workspace: null, kind: '', source: '', phone: '', result: '', reason: '' });
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks before the page is drawn again send one request.
  const sending = useRef(false);
  const saved = useRef(false);
  const kind = action.action;

  async function send() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setSent(true);
    setError(null);
    try {
      const { path, body } = complaintRequest(action, fields);
      const answer = await platformApi<{ changed?: boolean }>(path, { body });
      saved.current = true;
      const outcome = kind === 'record' ? (body.phone ? 'recordWithNumber' : 'record') : answer.changed === false ? `${kind}Unchanged` as const : kind;
      onClose({ sent: true, message: t(`saved.${outcome}`) });
    } catch (e) {
      // Closing twice or taking a number off twice does no harm; a second complaint would stay.
      setError(errorText(e, ERRORS, (code) => t(`errors.${code === 'failed' && kind !== 'record' ? 'failedSafe' : code}`)));
      setBusy(false);
      sending.current = false;
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose({ sent }); }}>
      {/* After a change to the result; else to the button that opened the form. */}
      <DialogContent className="sm:max-w-lg" finalFocus={() => (saved.current && results.current) || true}>
        <form onSubmit={(event) => { event.preventDefault(); void send(); }} className="flex min-w-0 flex-col gap-5">
          <DialogHeader>
            <DialogTitle>{t(`dialogs.${kind}.title`)}</DialogTitle>
            <DialogDescription>{t(`dialogs.${kind}.help`)}</DialogDescription>
            {kind === 'allow_number' && <p className="text-callout font-medium text-amber-700 dark:text-amber-300">{t('askedInWriting')}</p>}
            {action.action === 'close' && (
              <p className="text-callout text-foreground font-medium break-words"><Bdi>{action.complaint.accountName}</Bdi>, {t(`kinds.${action.complaint.kind}`)}</p>
            )}
          </DialogHeader>
          <ComplaintFieldset action={action} fields={fields} onChange={(change) => setFields({ ...fields, ...change })} />
          {error && <StatusMessage tone="error">{error}</StatusMessage>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onClose({ sent })}>{t('cancel')}</Button>
            <Button type="submit" disabled={busy || !filledIn(action, fields)}>{t(`dialogs.${kind}.confirm`)}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ComplaintFieldset({ action, fields, onChange }: { action: ComplaintAction; fields: ComplaintFields; onChange: (change: Partial<ComplaintFields>) => void }) {
  const t = useTranslations('Platform.voice.complaints');
  const select = (key: 'kind' | 'source' | 'result', options: { value: string; label: string }[]) => (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={`voice-complaint-${key}`}>{t(`fields.${key}`)}</Label>
      <OptionSelect id={`voice-complaint-${key}`} className="min-h-11 sm:min-h-9" placeholder={t('fields.choose')} value={fields[key]} options={options}
        onValueChange={(value) => onChange({ [key]: value })} />
    </div>
  );
  return (
    <>
      {action.action !== 'close' && <WorkspaceField value={fields.workspace} onChange={(workspace) => onChange({ workspace })} />}
      {action.action === 'record' && (
        <>
          {select('kind', VOICE_COMPLAINT_KINDS.map((value) => ({ value, label: t(`kinds.${value}`) })))}
          {select('source', VOICE_COMPLAINT_SOURCES.map((value) => ({ value, label: t(`sources.${value}`) })))}
        </>
      )}
      {action.action === 'close' ? select('result', VOICE_COMPLAINT_RESULTS.map((value) => ({ value, label: t(`results.${value}`) }))) : (
        <div className="flex min-w-0 flex-col gap-1.5">
          <Label htmlFor="voice-complaint-phone">{t(action.action === 'record' ? 'fields.phoneOptional' : 'fields.phone')}</Label>
          <Input id="voice-complaint-phone" type="tel" dir="ltr" autoComplete="off" maxLength={40} value={fields.phone} aria-describedby="voice-complaint-phone-hint"
            onChange={(event) => onChange({ phone: event.target.value })} />
          <p id="voice-complaint-phone-hint" className="text-footnote text-muted-foreground">{t('fields.phoneHint')}{action.action === 'record' && ` ${t('fields.phoneListed')}`}</p>
        </div>
      )}
      <VoiceReasonField id="voice-complaint-reason" hint={t('fields.reasonHint')} value={fields.reason} onChange={(reason) => onChange({ reason })} />
    </>
  );
}

/** Finds a workspace as the Subscribers page does. The owner's address tells two with the same name apart. */
export function WorkspaceField({ value, onChange }: { value: Workspace | null; onChange: (workspace: Workspace | null) => void }) {
  const t = useTranslations('Platform.voice.complaints.workspace');
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<{ tenants: PlatformTenantRow[]; nextCursor: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  async function find() {
    if (busy || !search.trim()) return;
    setBusy(true);
    setFailed(false);
    setFound(null);
    onChange(null);
    try {
      setFound(await platformApi(`/api/platform/tenants?${new URLSearchParams({ search: search.trim(), limit: String(FOUND_SHOWN) })}`));
    } catch {
      setFailed(true);
    }
    setBusy(false);
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor="voice-complaint-workspace">{t('label')}</Label>
      <div className="flex min-w-0 gap-2">
        <Input id="voice-complaint-workspace" autoComplete="off" maxLength={200} className="min-w-0 flex-1" value={search} aria-describedby="voice-complaint-workspace-hint"
          onChange={(event) => setSearch(event.target.value)}
          // Enter looks for the workspace; it does not send the form around it.
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void find(); } }} />
        <Button type="button" variant="outline" disabled={busy || !search.trim()} onClick={() => void find()}>{t('search')}</Button>
      </div>
      <p id="voice-complaint-workspace-hint" className="text-footnote text-muted-foreground">{t('hint')}</p>
      {failed && <StatusMessage tone="error">{t('failed')}</StatusMessage>}
      <p role="status" className="text-footnote text-muted-foreground">
        {busy ? t('searching') : found && (found.tenants.length === 0 ? t('none') : t(found.nextCursor ? 'more' : 'found', { count: found.tenants.length }))}
      </p>
      {found && found.tenants.length > 0 && (
        <ChoiceList label={t('choose')} className="relative max-h-60 shrink-0 overflow-y-auto">
          {found.tenants.map((tenant) => (
            <ChoiceRow key={tenant.accountId} name="voice-complaint-account" value={tenant.accountId} checked={value?.accountId === tenant.accountId}
              label={<Bdi className="break-words">{tenant.name}</Bdi>} help={<Bdi className="break-all">{tenant.ownerEmail ?? tenant.slug ?? tenant.accountId}</Bdi>}
              onChoose={() => onChange({ accountId: tenant.accountId, accountName: tenant.name })} />
          ))}
        </ChoiceList>
      )}
    </div>
  );
}
