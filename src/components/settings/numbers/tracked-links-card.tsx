'use client';

// Settings > Channels > WhatsApp: tracked chat links and QR codes (v1.3-j). Each link has its own short address, counts
// its clicks and the chats it brought, and can tag the contact and give the chat to a member or a team (v1.3-k). With
// NEXT_PUBLIC_QR_WEB_LINKS_ENABLED a link can open a web address instead, which can change later (backlog 299). Admins only (the
// routes refuse everyone else). Rendered only while NEXT_PUBLIC_CHAT_SOURCE_TRACKING_ENABLED is "true".
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Archive, ArchiveRestore, BarChart3, Code, Copy, Download, Pencil, Plus, Printer, QrCode, UserPlus, Users } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { authFetch, createAuthClient } from '@/lib/auth/client';
import { assignBody, assignValue, loadAssignOptions, type AssignOption } from '@/lib/chat-links/assign-options';
import { CLICKS_COUNTED_MAX, NAME_MAX, PREFILL_MAX, qrWebLinksUiEnabled, type AssignMode } from '@/lib/chat-links/config';
import type { AssigneeRow, ChatLinkDetails, ChatLinkRow } from '@/lib/chat-links/store';
import { createClient } from '@/lib/data/client';
import { useFormatter } from '@/lib/format/use-formatter';
import { encodeQr, qrSvgMarkup } from '@/lib/qr/encode';
import { cn } from '@/lib/utils';
import { chatButtonSnippet, waMeDigits } from '@/lib/whatsapp/chat-link';
import type { WhatsAppNumberDto } from '@/lib/whatsapp/number-admin';
import { openInNewTab } from '../billing/open-tab';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSheetFooter } from '../settings-row';
import { numberLabel } from './use-whatsapp-numbers';
import { downloadPng, saveBlob } from './whatsapp-link-card';

const API = '/api/chat-links';

export type TrackedLink = ChatLinkRow & { url: string };
interface TagOption { id: string; name: string }
export interface LinkDraft { id: string | null; name: string; /** Opens webUrl instead of a number; fixed once the link is made. */ web: boolean; webUrl: string; numberId: string; prefill: string; tagId: string; /** An AssignOption value, or '' for nobody. */ assign: string; mode: AssignMode }
export interface BulkDraft { target: 'members' | 'teams'; numberId: string; prefill: string; mode: AssignMode }

/** The form as the API takes it (pure). */
export const toBody = (draft: LinkDraft) => draft.web ? { name: draft.name.trim(), webUrl: draft.webUrl.trim() } : ({
  name: draft.name.trim(),
  whatsappConfigId: draft.numberId,
  prefill: draft.prefill.trim(),
  tagId: draft.tagId || null,
  assignTo: assignBody(draft.assign),
  assignMode: draft.mode,
});

/** The numbers a link can open: this member's, with a phone wa.me accepts. */
export const linkableNumbers = (numbers: WhatsAppNumberDto[]) =>
  numbers.filter((n) => !n.removed && n.accessible !== false && waMeDigits(n.display_phone_number));

export function TrackedLinksCard({ numbers }: { numbers: WhatsAppNumberDto[] }) {
  const t = useTranslations('ChatLinks');
  const [links, setLinks] = useState<TrackedLink[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tags, setTags] = useState<TagOption[]>([]);
  const [draft, setDraft] = useState<LinkDraft | null>(null);
  const [details, setDetails] = useState<TrackedLink | null>(null);
  const [people, setPeople] = useState<AssignOption[]>([]);
  const [bulk, setBulk] = useState<BulkDraft | null>(null);
  const [report, setReport] = useState(false);
  const [busy, setBusy] = useState(false);
  const [badAddress, setBadAddress] = useState(false);
  const usable = linkableNumbers(numbers);
  const firstNumber = (usable.find((n) => n.is_default) ?? usable[0])?.id ?? '';

  const load = useCallback(async () => {
    try {
      const res = await authFetch(API, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      setLinks(((await res.json()) as { links: TrackedLink[] }).links);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    void createClient().from('tags').select('id,name,archived_at').order('name').then(({ data }) =>
      setTags(((data ?? []) as (TagOption & { archived_at: string | null })[]).filter((tag) => !tag.archived_at)));
    void loadAssignOptions().then(setPeople).catch(() => undefined);
  }, [load]);

  function editDraft(next: LinkDraft | null) {
    setBadAddress(false);
    setDraft(next);
  }

  /** `path` '' makes a link, 'bulk' many, and a link's id changes it. */
  async function send(path: string, body: unknown): Promise<boolean> {
    const changes = path !== '' && path !== 'bulk';
    setBusy(true);
    try {
      const res = await authFetch(path ? `${API}/${path}` : API, {
        method: changes ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (res.ok) {
        if (path === 'bulk') toast.success(t('bulk.done', (await res.json()) as { created: number; skipped: number }));
        else toast.success(t(changes ? 'saved' : 'created'));
        await load();
        return true;
      }
      const { code } = (await res.json().catch(() => ({}))) as { code?: string };
      // Said at the field itself.
      if (code === 'web_address') setBadAddress(true);
      else toast.error(code && t.has(`errors.${code}`) ? t(`errors.${code}`) : t('saveFailed'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
    return false;
  }

  async function exportCsv() {
    try {
      const res = await authFetch(`${API}/export`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      saveBlob(await res.blob(), 'chat-links.csv');
    } catch {
      toast.error(t('exportFailed'));
    }
  }

  /** The sheet is a page of its own; a session that ran out is renewed first. */
  async function printSheet() {
    const url = `${API}/print`;
    try {
      const { opened } = await openInNewTab(async () => {
        const { data } = await createAuthClient().getSession();
        if (!data.session) throw new Error('signed_out');
        return url;
      });
      // The browser blocked the tab: open it here.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- an API document, not a Next.js page
      if (!opened) window.location.assign(url);
    } catch {
      toast.error(t('printFailed'));
    }
  }

  const startBulk = (target: BulkDraft['target']) => setBulk({ target, numberId: firstNumber, prefill: '', mode: 'if_unassigned' });

  return (
    <>
      <SettingsGroup
        title={t('title')}
        footer={t('footer')}
        testId="tracked-links-card"
        action={
          <Button size="sm" className="min-h-11 sm:min-h-8" disabled={!usable.length && !qrWebLinksUiEnabled()}
            onClick={() => editDraft({ id: null, name: '', web: !usable.length, webUrl: '', numberId: firstNumber, prefill: '', tagId: '', assign: '', mode: 'if_unassigned' })}>
            <Plus className="size-4" />
            {t('newLink')}
          </Button>
        }
        more={[
          { label: t('bulk.members'), icon: UserPlus, hidden: !links, disabled: !usable.length, onSelect: () => startBulk('members') },
          { label: t('bulk.teams'), icon: Users, hidden: !links || !people.some((p) => p.kind === 'team'), disabled: !usable.length, onSelect: () => startBulk('teams') },
          { label: t('print'), icon: Printer, hidden: !links?.some((link) => !link.archived_at && (link.number || link.web_url)), onSelect: () => void printSheet() },
          { label: t('report.title'), icon: BarChart3, hidden: !links?.length, onSelect: () => setReport(true) },
          { label: t('exportCsv'), icon: Download, hidden: !links?.length, onSelect: () => void exportCsv() },
        ]}
      >
        {failed ? <SettingsBlock><p role="alert" className="text-sm text-destructive">{t('loadFailed')}</p></SettingsBlock>
          : !links ? <SettingsBlock><PageLoading rows={2} /></SettingsBlock>
            : <TrackedLinkRows links={links} busy={busy} onDetails={setDetails}
                onEdit={(link) => editDraft({ id: link.id, name: link.name, web: Boolean(link.web_url), webUrl: link.web_url ?? '', numberId: link.whatsapp_config_id ?? '', prefill: link.prefill, tagId: link.tag_id ?? '',
                  assign: assignValue(link.assign_to), mode: link.assign_mode })}
                onArchive={(link) => void send(link.id, { archived: !link.archived_at })} />}
      </SettingsGroup>

      <Sheet open={draft !== null} onOpenChange={(open) => !open && editDraft(null)}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          {draft && (
            <TrackedLinkForm
              draft={draft}
              numbers={usable}
              tags={tags}
              people={people}
              savedTagName={links?.find((link) => link.id === draft.id)?.tag_name ?? null}
              savedAssignee={links?.find((link) => link.id === draft.id)?.assignee_label ?? null}
              badAddress={badAddress}
              busy={busy}
              onChange={editDraft}
              onSave={async () => { setBadAddress(false); if (await send(draft.id ?? '', toBody(draft))) editDraft(null); }}
            />
          )}
        </SheetContent>
      </Sheet>

      <Sheet open={details !== null} onOpenChange={(open) => !open && setDetails(null)}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          {details && <LinkDetailsPanel key={details.id} link={details} />}
        </SheetContent>
      </Sheet>

      <Sheet open={bulk !== null} onOpenChange={(open) => !open && setBulk(null)}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          {bulk && (
            <BulkLinksForm draft={bulk} numbers={usable} busy={busy} onChange={setBulk} onSave={async () => {
              if (await send('bulk', { target: bulk.target, whatsappConfigId: bulk.numberId, prefill: bulk.prefill.trim(), assignMode: bulk.mode })) setBulk(null);
            }} />
          )}
        </SheetContent>
      </Sheet>

      <Sheet open={report} onOpenChange={setReport}>
        <SheetContent size="lg" className="w-full gap-4 overflow-y-auto p-4">
          {report && <AssigneeReportPanel />}
        </SheetContent>
      </Sheet>
    </>
  );
}

export function TrackedLinkRows({ links, busy, onEdit, onDetails, onArchive }: {
  links: TrackedLink[];
  busy: boolean;
  onEdit: (link: TrackedLink) => void;
  onDetails: (link: TrackedLink) => void;
  onArchive: (link: TrackedLink) => void;
}) {
  const t = useTranslations('ChatLinks');
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  };
  if (!links.length) return <SettingsBlock><p className="text-sm text-muted-foreground">{t('empty')}</p></SettingsBlock>;
  return links.map((link) => {
    const file = `chat-link-${link.code}`;
    return (
      <div key={link.id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex items-center gap-2 py-3 ps-4 pe-2')} data-testid="tracked-link">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className={cn('truncate text-sm font-medium', link.archived_at ? 'text-muted-foreground' : 'text-foreground')}>{link.name}</p>
          <p className="truncate font-mono text-xs text-muted-foreground" dir="ltr">{link.url}</p>
          {link.web_url && <p className="truncate text-xs text-muted-foreground" dir="auto">{t('opensAddress', { address: link.web_url })}</p>}
          <p className="text-xs text-muted-foreground">
            {[
              ...(link.archived_at ? [t('archived')] : []),
              ...(link.web_url ? [] : [link.number ? <bdi key="number">+{link.number}</bdi> : t('numberGone')]),
              link.clicks_90d > CLICKS_COUNTED_MAX ? t('clicksOver', { count: CLICKS_COUNTED_MAX }) : t('clicks', { count: link.clicks_90d }),
              ...(link.web_url ? [] : [t('chats', { count: link.chats })]),
              ...(link.tag_name ? [t('tagged', { tag: link.tag_name })] : []),
              ...(!link.assign_to ? [] : [link.assignee_ok && link.assignee_label ? t('assignsTo', { name: link.assignee_label })
                : link.assignee_label ? t('assigneeCannot', { name: link.assignee_label }) : t('assigneeGone')]),
            ].map((part, index) => <span key={index}>{index ? ' · ' : ''}{part}</span>)}
          </p>
        </div>
        <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-9" aria-label={t('copyLinkOf', { name: link.name })} onClick={() => void copy(link.url)}>
          <Copy className="size-4" />
        </Button>
        <SettingsMoreMenu
          className="shrink-0"
          label={t('moreFor', { name: link.name })}
          actions={[
            { label: t('details'), icon: BarChart3, onSelect: () => onDetails(link) },
            { label: t('edit'), icon: Pencil, onSelect: () => onEdit(link) },
            { label: t('qrPng'), icon: QrCode, onSelect: () => downloadPng(encodeQr(link.url), `${file}.png`) },
            { label: t('qrSvg'), icon: QrCode, onSelect: () => saveBlob(new Blob([qrSvgMarkup(encodeQr(link.url))], { type: 'image/svg+xml' }), `${file}.svg`) },
            { label: t('copyButton'), icon: Code, hidden: Boolean(link.web_url), onSelect: () => void copy(chatButtonSnippet(link.url, t('buttonLabel'), { trackPage: true })) },
            { label: link.archived_at ? t('restore') : t('archive'), icon: link.archived_at ? ArchiveRestore : Archive, disabled: busy, onSelect: () => onArchive(link) },
          ]}
        />
      </div>
    );
  });
}

function NumberField({ value, numbers, onChange }: { value: string; numbers: WhatsAppNumberDto[]; onChange: (id: string) => void }) {
  const t = useTranslations('ChatLinks');
  const tNumbers = useTranslations('whatsappNumbers');
  return (
    <div className="space-y-1.5">
      <Label htmlFor="chat-link-number">{t('number')}</Label>
      <OptionSelect id="chat-link-number" value={value} onValueChange={onChange}
        options={[
          ...(numbers.some((n) => n.id === value) ? [] : [{ value, label: t('chooseNumber'), disabled: true }]),
          ...numbers.map((n) => ({ value: n.id, label: numberLabel(n, (key, values) => tNumbers(key, values)) })),
        ]} />
    </div>
  );
}

function WebAddressField({ value, bad, onChange }: { value: string; bad: boolean; onChange: (url: string) => void }) {
  const t = useTranslations('ChatLinks');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (bad) ref.current?.focus(); }, [bad]);
  return (
    <div className="space-y-1.5">
      <Label htmlFor="chat-link-web">{t('webAddress')}</Label>
      <Input ref={ref} id="chat-link-web" type="url" dir="ltr" value={value} placeholder="https://example.com/menu" autoComplete="off" spellCheck={false}
        aria-invalid={bad || undefined} aria-describedby={`chat-link-web-hint${bad ? ' chat-link-web-error' : ''}`}
        onChange={(e) => onChange(e.target.value)} />
      {bad && <p id="chat-link-web-error" role="alert" className="text-xs text-destructive">{t('errors.web_address')}</p>}
      <p id="chat-link-web-hint" className="text-xs text-muted-foreground">{t('webAddressHint')}</p>
    </div>
  );
}

function PrefillField({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const t = useTranslations('ChatLinks');
  return (
    <div className="space-y-1.5">
      <Label htmlFor="chat-link-prefill">{t('prefill')}</Label>
      <Textarea id="chat-link-prefill" value={value} maxLength={PREFILL_MAX} placeholder={t('prefillPlaceholder')} className="min-h-20"
        onChange={(e) => onChange(e.target.value)} />
      <p className="text-xs text-muted-foreground">{t('prefillHint')}</p>
    </div>
  );
}

function AssignModeField({ value, onChange }: { value: AssignMode; onChange: (mode: AssignMode) => void }) {
  const t = useTranslations('ChatLinks');
  return (
    <div className="space-y-1.5">
      <Label htmlFor="chat-link-assign-mode">{t('assignMode')}</Label>
      <OptionSelect id="chat-link-assign-mode" value={value} onValueChange={(mode) => onChange(mode as AssignMode)}
        options={[{ value: 'if_unassigned', label: t('mode.if_unassigned') }, { value: 'always', label: t('mode.always') }]} />
      <p className="text-xs text-muted-foreground">{t(`modeHint.${value}`)}</p>
    </div>
  );
}

export function TrackedLinkForm({ draft, numbers, tags, savedTagName, people, savedAssignee, badAddress = false, busy, onChange, onSave }: {
  draft: LinkDraft;
  numbers: WhatsAppNumberDto[];
  tags: TagOption[];
  /** The saved tag's name, for a tag that was archived since. */
  savedTagName: string | null;
  people: AssignOption[];
  /** The saved person's or team's name, for one who can no longer be chosen. */
  savedAssignee: string | null;
  /** The server refused the web address. */
  badAddress?: boolean;
  busy: boolean;
  onChange: (draft: LinkDraft) => void;
  onSave: () => void;
}) {
  const t = useTranslations('ChatLinks');
  const known = numbers.some((n) => n.id === draft.numberId);
  return (
    <>
      <SheetHeader className="p-0 pe-8">
        <SheetTitle>{draft.id ? t('editLink') : t('newLink')}</SheetTitle>
        <SheetDescription>{t('formDesc')}</SheetDescription>
      </SheetHeader>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="chat-link-name">{t('name')}</Label>
          <Input id="chat-link-name" value={draft.name} maxLength={NAME_MAX} placeholder={t('namePlaceholder')} autoComplete="off"
            onChange={(e) => onChange({ ...draft, name: e.target.value })} />
        </div>
        {!draft.id && qrWebLinksUiEnabled() && (
          <div className="space-y-1.5">
            <p aria-hidden className="text-sm leading-none font-medium">{t('opens')}</p>
            <SegmentedControl aria-label={t('opens')} wrap value={draft.web ? 'web' : 'whatsapp'} onValueChange={(kind) => onChange({ ...draft, web: kind === 'web' })}
              options={[{ value: 'whatsapp', label: t('opensWhatsApp') }, { value: 'web', label: t('webAddress') }]} />
          </div>
        )}
        {draft.web ? <WebAddressField value={draft.webUrl} bad={badAddress} onChange={(webUrl) => onChange({ ...draft, webUrl })} /> : <>
        <NumberField value={draft.numberId} numbers={numbers} onChange={(numberId) => onChange({ ...draft, numberId })} />
        <PrefillField value={draft.prefill} onChange={(prefill) => onChange({ ...draft, prefill })} />
        <div className="space-y-1.5">
          <Label htmlFor="chat-link-tag">{t('tag')}</Label>
          <OptionSelect id="chat-link-tag" value={draft.tagId} onValueChange={(tagId) => onChange({ ...draft, tagId })}
            options={[
              { value: '', label: t('noTag') },
              ...tags.map((tag) => ({ value: tag.id, label: tag.name })),
              ...(draft.tagId && !tags.some((tag) => tag.id === draft.tagId) ? [{ value: draft.tagId, label: savedTagName ?? t('tag') }] : []),
            ]} />
          <p className="text-xs text-muted-foreground">{t('tagHint')}</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="chat-link-assign">{t('assign')}</Label>
          <OptionSelect id="chat-link-assign" value={draft.assign} onValueChange={(assign) => onChange({ ...draft, assign })}
            options={[
              { value: '', label: t('assignNobody') },
              ...people.map((p) => ({ value: p.value, label: p.name, group: t(p.kind === 'team' ? 'assignTeams' : 'assignMembers') })),
              ...(draft.assign && !people.some((p) => p.value === draft.assign) ? [{ value: draft.assign, label: savedAssignee ?? t('assigneeGone') }] : []),
            ]} />
          {draft.assign && <p className="text-xs text-muted-foreground">{t('assignHint')}</p>}
        </div>
        {draft.assign && <AssignModeField value={draft.mode} onChange={(mode) => onChange({ ...draft, mode })} />}
        </>}
      </div>
      <SettingsSheetFooter cancel>
        <Button disabled={busy || !draft.name.trim() || !(draft.web ? draft.webUrl.trim() : known)} onClick={onSave}>{t(draft.id ? 'save' : 'create')}</Button>
      </SettingsSheetFooter>
    </>
  );
}

export function BulkLinksForm({ draft, numbers, busy, onChange, onSave }: {
  draft: BulkDraft;
  numbers: WhatsAppNumberDto[];
  busy: boolean;
  onChange: (draft: BulkDraft) => void;
  onSave: () => void;
}) {
  const t = useTranslations('ChatLinks');
  return (
    <>
      <SheetHeader className="p-0 pe-8">
        <SheetTitle>{t(`bulk.${draft.target}`)}</SheetTitle>
        <SheetDescription>{t('bulk.desc')}</SheetDescription>
      </SheetHeader>
      <div className="space-y-4">
        <NumberField value={draft.numberId} numbers={numbers} onChange={(numberId) => onChange({ ...draft, numberId })} />
        <PrefillField value={draft.prefill} onChange={(prefill) => onChange({ ...draft, prefill })} />
        <AssignModeField value={draft.mode} onChange={(mode) => onChange({ ...draft, mode })} />
        <p className="text-xs text-muted-foreground">{t('assignHint')}</p>
      </div>
      <SettingsSheetFooter cancel>
        <Button disabled={busy || !numbers.some((n) => n.id === draft.numberId)} onClick={onSave}>{t('bulk.create')}</Button>
      </SettingsSheetFooter>
    </>
  );
}

function AssigneeReportPanel() {
  const t = useTranslations('ChatLinks');
  const [rows, setRows] = useState<AssigneeRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    authFetch(`${API}/report`, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return ((await res.json()) as { rows: AssigneeRow[] }).rows;
      })
      .then((next) => { if (live) setRows(next); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, []);
  return (
    <>
      <SheetHeader className="p-0 pe-8">
        <SheetTitle>{t('report.title')}</SheetTitle>
        <SheetDescription>{t('report.desc')}</SheetDescription>
      </SheetHeader>
      {failed ? <p role="alert" className="text-sm text-destructive">{t('report.failed')}</p> : rows ? <AssigneeReportTable rows={rows} /> : <PageLoading rows={4} />}
    </>
  );
}

export function AssigneeReportTable({ rows }: { rows: AssigneeRow[] }) {
  const t = useTranslations('ChatLinks');
  const format = useFormatter();
  const columns = ['links', 'clicks', 'chats', 'contacts', 'assigned'] as const;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t('report.who')}</TableHead>
          {columns.map((key) => <TableHead key={key} className="text-end">{t(`report.${key}`)}</TableHead>)}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row, index) => (
          <TableRow key={index}>
            <TableCell className={cn('max-w-48 truncate', !row.label && 'text-muted-foreground')}>
              {row.kind === 'none' ? t('assignNobody') : row.label ?? t('assigneeGone')}
            </TableCell>
            {columns.map((key) => (
              <TableCell key={key} className="text-end tabular-nums">
                {key === 'clicks' ? `${format.number(row.clicks_90d)}${row.clicks_over ? '+' : ''}` : format.number(row[key])}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function LinkDetailsPanel({ link }: { link: TrackedLink }) {
  const t = useTranslations('ChatLinks');
  const [data, setData] = useState<ChatLinkDetails | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    authFetch(`${API}/${link.id}`, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as ChatLinkDetails;
      })
      .then((body) => { if (live) setData(body); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [link.id]);
  return (
    <>
      <SheetHeader className="p-0 pe-8">
        <SheetTitle>{link.name}</SheetTitle>
        <SheetDescription>{t('detailsDesc')}</SheetDescription>
      </SheetHeader>
      {failed ? <p role="alert" className="text-sm text-destructive">{t('loadFailed')}</p> : data ? <LinkDetailsView link={link} details={data} /> : <PageLoading rows={4} />}
    </>
  );
}

export function LinkDetailsView({ link, details }: { link: TrackedLink; details: ChatLinkDetails }) {
  const t = useTranslations('ChatLinks');
  const format = useFormatter();
  const list = (title: string, rows: { key: string; label: string; clicks: number }[]) => (
    <section className="space-y-2">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <ul className="overflow-hidden rounded-group border border-separator bg-grouped-surface">
        {rows.map((row) => (
          <li key={row.key} className={cn(SETTINGS_ROW_HAIRLINE, 'flex items-center justify-between gap-3 px-4 py-2.5 text-sm')}>
            <span className="min-w-0 break-all">{row.label}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{t('clicks', { count: row.clicks })}</span>
          </li>
        ))}
      </ul>
    </section>
  );
  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        {[...(link.web_url ? [] : [t('chats', { count: link.chats }), t('contacts', { count: link.contacts })]),
          ...(link.last_click_at ? [t('lastClick', { date: format.dateTime(new Date(link.last_click_at), { dateStyle: 'medium', timeStyle: 'short' }) })] : [])].join(' · ')}
      </p>
      {!details.devices.length ? <p className="text-sm text-muted-foreground">{t('noClicks')}</p> : (
        <>
          <p className="text-sm">{t('last30Days', { count: details.days.reduce((sum, day) => sum + day.clicks, 0) })}</p>
          {list(t('topPages'), details.pages.map((p, i) => ({ key: String(i), label: p.host ? `${p.host}${p.path ?? ''}` : t('directPage'), clicks: p.clicks })))}
          {list(t('devices'), details.devices.map((d) => ({ key: d.device, label: t(`device.${d.device}`), clicks: d.clicks })))}
        </>
      )}
    </div>
  );
}
