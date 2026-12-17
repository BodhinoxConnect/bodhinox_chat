'use client';

// Settings > Channels > WhatsApp: tracked chat links and QR codes (v1.3-j). Each link has its own short address, counts
// its clicks and the chats it brought, and can tag the contact. Admins only (the routes refuse everyone else). Rendered
// only while NEXT_PUBLIC_CHAT_SOURCE_TRACKING_ENABLED is "true".
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Archive, ArchiveRestore, BarChart3, Code, Copy, Download, Pencil, Plus, QrCode } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import { CLICKS_COUNTED_MAX, NAME_MAX, PREFILL_MAX } from '@/lib/chat-links/config';
import type { ChatLinkDetails, ChatLinkRow } from '@/lib/chat-links/store';
import { createClient } from '@/lib/data/client';
import { useFormatter } from '@/lib/format/use-formatter';
import { encodeQr, qrSvgMarkup } from '@/lib/qr/encode';
import { cn } from '@/lib/utils';
import { chatButtonSnippet, waMeDigits } from '@/lib/whatsapp/chat-link';
import type { WhatsAppNumberDto } from '@/lib/whatsapp/number-admin';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu } from '../settings-row';
import { numberLabel } from './use-whatsapp-numbers';
import { downloadPng, saveBlob } from './whatsapp-link-card';

const API = '/api/chat-links';

export type TrackedLink = ChatLinkRow & { url: string };
interface TagOption { id: string; name: string }
export interface LinkDraft { id: string | null; name: string; numberId: string; prefill: string; tagId: string }

/** The form as the API takes it (pure). */
export const toBody = (draft: LinkDraft) => ({
  name: draft.name.trim(),
  whatsappConfigId: draft.numberId,
  prefill: draft.prefill.trim(),
  tagId: draft.tagId || null,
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
  const [busy, setBusy] = useState(false);
  const usable = linkableNumbers(numbers);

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
  }, [load]);

  async function send(id: string | null, body: unknown): Promise<boolean> {
    setBusy(true);
    try {
      const res = await authFetch(id ? `${API}/${id}` : API, {
        method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (res.ok) {
        toast.success(t(id ? 'saved' : 'created'));
        await load();
        return true;
      }
      const { code } = (await res.json().catch(() => ({}))) as { code?: string };
      toast.error(code && t.has(`errors.${code}`) ? t(`errors.${code}`) : t('saveFailed'));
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

  return (
    <>
      <SettingsGroup
        title={t('title')}
        footer={t('footer')}
        testId="tracked-links-card"
        action={
          <Button size="sm" className="min-h-11 sm:min-h-8" disabled={!usable.length}
            onClick={() => setDraft({ id: null, name: '', numberId: (usable.find((n) => n.is_default) ?? usable[0]).id, prefill: '', tagId: '' })}>
            <Plus className="size-4" />
            {t('newLink')}
          </Button>
        }
        more={links?.length ? [{ label: t('exportCsv'), icon: Download, onSelect: () => void exportCsv() }] : []}
      >
        {failed ? <SettingsBlock><p role="alert" className="text-sm text-destructive">{t('loadFailed')}</p></SettingsBlock>
          : !links ? <SettingsBlock><PageLoading rows={2} /></SettingsBlock>
            : <TrackedLinkRows links={links} busy={busy} onDetails={setDetails}
                onEdit={(link) => setDraft({ id: link.id, name: link.name, numberId: link.whatsapp_config_id ?? '', prefill: link.prefill, tagId: link.tag_id ?? '' })}
                onArchive={(link) => void send(link.id, { archived: !link.archived_at })} />}
      </SettingsGroup>

      <Sheet open={draft !== null} onOpenChange={(open) => !open && setDraft(null)}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          {draft && (
            <TrackedLinkForm
              draft={draft}
              numbers={usable}
              tags={tags}
              savedTagName={links?.find((link) => link.id === draft.id)?.tag_name ?? null}
              busy={busy}
              onChange={setDraft}
              onSave={async () => { if (await send(draft.id, toBody(draft))) setDraft(null); }}
            />
          )}
        </SheetContent>
      </Sheet>

      <Sheet open={details !== null} onOpenChange={(open) => !open && setDetails(null)}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          {details && <LinkDetailsPanel key={details.id} link={details} />}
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
          <p className="text-xs text-muted-foreground">
            {[
              ...(link.archived_at ? [t('archived')] : []),
              link.number ? <bdi key="number">+{link.number}</bdi> : t('numberGone'),
              link.clicks_90d > CLICKS_COUNTED_MAX ? t('clicksOver', { count: CLICKS_COUNTED_MAX }) : t('clicks', { count: link.clicks_90d }),
              t('chats', { count: link.chats }),
              ...(link.tag_name ? [t('tagged', { tag: link.tag_name })] : []),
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
            { label: t('copyButton'), icon: Code, onSelect: () => void copy(chatButtonSnippet(link.url, t('buttonLabel'))) },
            { label: link.archived_at ? t('restore') : t('archive'), icon: link.archived_at ? ArchiveRestore : Archive, disabled: busy, onSelect: () => onArchive(link) },
          ]}
        />
      </div>
    );
  });
}

export function TrackedLinkForm({ draft, numbers, tags, savedTagName, busy, onChange, onSave }: {
  draft: LinkDraft;
  numbers: WhatsAppNumberDto[];
  tags: TagOption[];
  /** The saved tag's name, for a tag that was archived since. */
  savedTagName: string | null;
  busy: boolean;
  onChange: (draft: LinkDraft) => void;
  onSave: () => void;
}) {
  const t = useTranslations('ChatLinks');
  const tNumbers = useTranslations('whatsappNumbers');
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
        <div className="space-y-1.5">
          <Label htmlFor="chat-link-number">{t('number')}</Label>
          <OptionSelect id="chat-link-number" value={draft.numberId} onValueChange={(numberId) => onChange({ ...draft, numberId })}
            options={[
              ...(known ? [] : [{ value: draft.numberId, label: t('chooseNumber'), disabled: true }]),
              ...numbers.map((n) => ({ value: n.id, label: numberLabel(n, (key, values) => tNumbers(key, values)) })),
            ]} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="chat-link-prefill">{t('prefill')}</Label>
          <Textarea id="chat-link-prefill" value={draft.prefill} maxLength={PREFILL_MAX} placeholder={t('prefillPlaceholder')} className="min-h-20"
            onChange={(e) => onChange({ ...draft, prefill: e.target.value })} />
          <p className="text-xs text-muted-foreground">{t('prefillHint')}</p>
        </div>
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
      </div>
      <SheetFooter className="flex-row justify-end p-0">
        <Button disabled={busy || !draft.name.trim() || !known} onClick={onSave}>{t(draft.id ? 'save' : 'create')}</Button>
      </SheetFooter>
    </>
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
        {[t('chats', { count: link.chats }), t('contacts', { count: link.contacts }),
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
