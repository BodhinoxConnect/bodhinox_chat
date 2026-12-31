'use client';

import { ContactAppointmentsCard } from "@/components/appointments/contact-appointments-card";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useNow, useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import { ArrowUp, Clock, RefreshCw, Copy, Check, ChevronRight, IdCard, ListChecks, Pencil, Plus, StickyNote, Tag, Ticket, UserRound, Workflow } from 'lucide-react';
import { PanelIcon } from '@/components/inbox/panel-icon';
import { NewTagForm, TAGS_CHANGED } from '@/components/inbox/new-tag-form';
import { BotPauseControl } from '@/components/inbox/bot-pause-control';
import { ContactPhoto } from '@/components/inbox/contact-photo';
import { KhagaSection } from '@/components/inbox/khaga-section';
import { useAssistAvailability } from '@/components/inbox/ai-assist/use-ai-assist';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { LeadTasks } from '@/components/tasks/lead-tasks';
import { leadTaskCount } from '@/components/tasks/use-lead-tasks';
import { ContactTickets } from '@/components/customer-tickets/contact-tickets';
import { ticketCount } from '@/components/customer-tickets/use-tickets';
import { createClient } from '@/lib/data/client';
import { addContactTag, deleteContactTag } from '@/lib/contacts/tag-api';
import {
  loadContactDetails,
  loadWorkspaceLists,
  saveContactBasics,
  saveContactField,
  createAddressField,
  flowAnswers,
  type ContactDetails,
  type WorkspaceLists,
} from '@/lib/inbox/contact-details';
import { CONTACT_RECORDS_CHANGED, type PanelChange } from '@/lib/inbox/panel-reload';
import type { ContactCommerceSummary } from '@/lib/contacts/commerce-summary';
import { LeadStageSection } from '@/components/inbox/lead-stage-section';
import { SidebarCommerce, loadContactSummary } from '@/components/inbox/sidebar-commerce';
import { contactHandle } from '@/lib/whatsapp/wa-identity';
import { MASK_CHAR } from '@/lib/inbox/masking';
import type { Contact, ConversationChannel } from '@/types';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { OrderedCards } from '@/components/inbox/ordered-cards';
import { useInboxLayout } from '@/components/inbox/use-inbox-layout';
import { Bdi, Ltr } from "@/components/ui/bdi";
import { safeName } from "@/lib/ui/bidi";
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { ScrollArea } from '@/components/ui/scroll-area';
import { HandlingHistory } from '@/components/inbox/handling-history';
import { LabelPicker } from '@/components/inbox/label-picker';
import type { InboxFolders } from '@/components/inbox/use-inbox-folders';
import { AiSuggestionsCard } from '@/components/contacts/ai-suggestions-card';
import { InstagramFacts } from '@/components/contacts/instagram-facts';
import { TagMark, useTagHint } from '@/components/contacts/tag-mark';
import { ConsentSection } from '@/components/inbox/consent';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { WebsiteVisitSection } from '@/components/inbox/website-visit-section';
import type { CrmProposals } from '@/components/inbox/crm-proposals';
import CrmSection from '@/components/inbox/crm-section';
import { AdReferralBadge } from '@/components/inbox/ad-referral-badge';
import { ChatSourceBadge } from '@/components/inbox/chat-source-badge';
import { chatSourceTrackingUiEnabled } from '@/lib/chat-links/config';
import { CallPermissionPanel } from '@/components/calls/call-permission-panel';
import { ConversationAccountBadge } from '@/components/instagram/conversation-account';
import { useMessengerPages } from '@/components/messenger/use-messenger-pages';
import { useInstagramAccounts } from '@/components/instagram/use-instagram-accounts';
import { ConversationNumberBadge } from '@/components/settings/numbers/conversation-number';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';

interface ContactSidebarProps {
  contact: Contact | null;
  /**
   * A realtime change to this contact or its deals (src/lib/inbox/panel-reload.ts).
   * Nothing else reloads the panel: not new messages, not the stream's resync.
   */
  change?: PanelChange | null;
  /** Changes when the open conversation's assignee or status changes, so its history reloads. */
  handlingKey?: string;
  onUpdated?: (contact: Contact) => void;
  onCollapse?: () => void;
  /** The open conversation's channel (from its row); Instagram is marked. */
  channel?: ConversationChannel;
  /** The open conversation, for its advisory AI assessment (hidden without it). */
  conversationId?: string | null;
  /** The open conversation's number / Instagram account, named beside its channel with 2+ of a kind. */
  onAccount?: { channel?: string | null; whatsapp_config_id?: string | null; instagram_account_id?: string | null } | null;
  /** Stage 5: labels and favourites of the open conversation (hidden without them). */
  folders?: InboxFolders;
  /** A04 (198): labels can be topics here (features.inbox_rules). */
  topics?: boolean;
  /** The open conversation's pause flag, for the Automation section (remounts the control when it changes). */
  botPaused?: boolean;
  pauseKey?: string;
  /** When the open conversation's last message came, shown under the channel. */
  lastMessageAt?: string | null;
  /** v3.4-e: what the AI proposes to change in the CRM (empty while it is off). */
  crmProposals?: CrmProposals;
}

export function ContactSidebar({
  contact,
  change,
  handlingKey,
  onUpdated,
  onCollapse,
  channel = 'whatsapp',
  conversationId,
  onAccount = null,
  folders,
  topics = false,
  botPaused = false,
  pauseKey,
  lastMessageAt = null,
  crmProposals,
}: ContactSidebarProps) {
  const t = useTranslations('Inbox.sidebar');
  const tTags = useTranslations('Settings.tagsAndFields');
  const tThread = useTranslations('Inbox.messageThread');
  const tChannel = useTranslations('Inbox.channel');
  const { numbers: whatsappNumbers } = useWhatsAppNumbers();
  const igAccounts = useInstagramAccounts();
  const messengerPages = useMessengerPages();
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const tList = useTranslations('Inbox.conversationList');
  const { accountId, user, canSendMessages, canEditSettings } = useAuth();
  // v3.2-a: the contact's own data follows the contacts level; labels and AI stay with the chat.
  const canEditContact = useCan('send-messages', 'contacts');
  const canAdminContact = useCan('edit-settings', 'contacts');
  const tagHint = useTagHint();
  const canTask = useCan('send-messages', 'tasks');
  const { isOpen } = useAreaAccess();
  // AI summary for staff, when the workspace turned it on.
  const assist = useAssistAvailability(canSendMessages);
  const [data, setData] = useState<ContactDetails | null>(null);
  const [lists, setLists] = useState<WorkspaceLists | null>(null);
  const [summary, setSummary] = useState<ContactCommerceSummary | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [basics, setBasics] = useState({ name: '', email: '', company: '' });
  const [values, setValues] = useState<Record<string, string>>({});
  const [newNote, setNewNote] = useState('');
  const [copied, setCopied] = useState(false);
  /** Tags section open, and its picker showing (the header's + opens both). */
  const [tagsOpen, setTagsOpen] = useState(false);
  /** Details and Notes open (their header buttons open them), the field just copied, the note field. */
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  // v1.3-i: the contact's open tasks (hidden while tasks on leads are off).
  const workspaceChannels = useWorkspaceChannels().data;
  // A03: the member's own order of the cards.
  const cardOrder = useInboxLayout().cards;
  const tasksOn = workspaceChannels?.tasks === true;
  const [openTasks, setOpenTasks] = useState<number | null>(null);
  // v2.2-d: the contact's customer tickets (hidden while they are off).
  const ticketsOn = workspaceChannels?.tickets === true;
  const tTickets = useTranslations('CustomerTickets');
  const [openTickets, setOpenTickets] = useState<number | null>(null);
  const [pickingTags, setPickingTags] = useState(false);
  /** Details shows only fields with a value until this is on. */
  const [showAllFields, setShowAllFields] = useState(false);
  /** Bumped by Refresh and the panel's own saves, for the sections that load themselves. */
  const [panelToken, setPanelToken] = useState(0);
  const request = useRef(0);
  const summaryRequest = useRef(0);
  const contactId = contact?.id;
  const loadError = t('loadError');
  const reloadSummary = useCallback(async () => {
    if (!contactId) return;
    const current = ++summaryRequest.current;
    try {
      const next = await loadContactSummary(contactId);
      if (current === summaryRequest.current) setSummary(next);
    } catch {
      if (current === summaryRequest.current) setError(loadError);
    }
  }, [contactId, loadError]);
  const reload = useCallback(async (options: { lists?: 'cached' | 'fresh' } = {}) => {
    if (!contactId) return null;
    const current = ++request.current;
    setLoading(true);
    try {
      const [next, nextLists] = await Promise.all([
        loadContactDetails(contactId),
        options.lists && accountId ? loadWorkspaceLists(accountId, { fresh: options.lists === 'fresh' }) : null,
      ]);
      if (current !== request.current) return null;
      setData(next);
      if (nextLists) setLists(nextLists);
      setError('');
      return next;
    } catch (err) {
      if (current === request.current)
        setError(err instanceof Error ? err.message : loadError);
      return null;
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [contactId, accountId, loadError]);
  const reloadProposals = crmProposals?.reload;
  const refreshAll = useCallback(() => {
    setPanelToken((n) => n + 1);
    void reload({ lists: 'fresh' });
    void reloadSummary();
    reloadProposals?.();
  }, [reload, reloadSummary, reloadProposals]);
  // The open contact: everything once (the tag and field lists from the session cache).
  useEffect(() => {
    void reload({ lists: 'cached' });
    void reloadSummary();
    return () => {
      // These counters track async requests, rather than DOM elements.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      request.current++;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      summaryRequest.current++;
    };
  }, [reload, reloadSummary]);
  // A realtime change: only the part it touched. A change seen before this panel mounted is ignored.
  const seenChange = useRef(change?.seq ?? 0);
  useEffect(() => {
    if (!change || change.seq <= seenChange.current) return;
    seenChange.current = change.seq;
    if (change.kind === 'contact') void reload();
    else void reloadSummary();
  }, [change, reload, reloadSummary]);
  // An order, quote, deal or booking made from the composer for this contact.
  useEffect(() => {
    if (!contactId) return;
    const onChanged = (event: Event) => {
      if ((event as CustomEvent<{ contactId: string }>).detail?.contactId === contactId) void reloadSummary();
    };
    window.addEventListener(CONTACT_RECORDS_CHANGED, onChanged);
    return () => window.removeEventListener(CONTACT_RECORDS_CHANGED, onChanged);
  }, [contactId, reloadSummary]);
  async function mutate(action: () => Promise<unknown>) {
    if (busy || !canEditContact) return;
    setBusy(true);
    setError('');
    try {
      await action();
      setPanelToken((n) => n + 1);
      const next = await reload();
      if (next) onUpdated?.({ ...next.contact, tags: next.tags });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('saveError'));
    } finally {
      setBusy(false);
    }
  }
  /** Makes a tag and puts it on the contact; a tag that already has this name is used instead of a second one. */
  async function createTag(name: string, color: string) {
    let made = false;
    await mutate(async () => {
      if (!contactId || !user || !accountId) return;
      let id = lists?.availableTags.find((tag) => tag.name.trim().toLowerCase() === name.toLowerCase())?.id;
      if (!id) {
        // account_id is mandatory on every account-scoped insert (NOT NULL + row rules, no default).
        const { data: row, error: failed } = await createClient()
          .from('tags').insert({ user_id: user.id, account_id: accountId, name, color }).select('id').single();
        if (failed || !row) throw new Error(tTags('failedToCreateTag'));
        id = (row as { id: string }).id;
        window.dispatchEvent(new Event(TAGS_CHANGED));
        setLists(await loadWorkspaceLists(accountId, { fresh: true }));
      }
      made = true;
      await addContactTag(contactId, id);
    });
    return made;
  }
  if (!contact) return null;
  const current = data?.contact ?? contact;
  const isMessenger = channel === 'messenger';
  // On Messenger (v2.3-f) only a phone number, never a WhatsApp name or id.
  const handle = isMessenger ? current.phone?.trim() ?? '' : contactHandle(current);
  // A website visitor (v1.2-w3) or a Facebook user (v2.3-f) has neither a name nor a number until someone adds one.
  const visitorName = channel === 'webchat' ? tList('websiteVisitor') : isMessenger ? tList('facebookUser') : '';
  // Masked members get "+91 98•••••210" from the server; copying that is
  // useless, so it is shown as plain text.
  const handleMasked = handle.includes(MASK_CHAR);
  const disabled = busy || !canEditContact || !data;
  const inputClass =
    'w-full rounded-xl border border-border bg-card px-3 py-2 text-sm disabled:opacity-60';
  const countClass = 'bg-muted text-muted-foreground rounded-full px-1.5 text-[11px] font-semibold tabular-nums';
  // Collapsible sections: a quiet summary row with a chevron (inbox.css).
  const summaryClass = 'studio-sec-summary flex h-9 cursor-pointer list-none items-center gap-2 text-[13px] font-semibold';
  const customFields = lists?.customFields ?? [];
  const addressExists = !lists || customFields.some(
    (field) => field.field_name.trim().toLowerCase() === 'address'
  );
  const accountBadge = !onAccount ? null : channel === 'instagram' || isMessenger
    ? <ConversationAccountBadge conversation={onAccount} accounts={isMessenger ? messengerPages : igAccounts} className="ms-1.5 text-[11px]" />
    : <ConversationNumberBadge conversation={onAccount} numbers={whatsappNumbers} className="ms-1.5 text-[11px]" />;
  const detailRows: Array<{ key: string; label: string; value: string | null | undefined; extra?: ReactNode }> = [
    { key: 'phone', label: t('phone'), value: current.phone },
    { key: 'email', label: t('email'), value: current.email },
    { key: 'company', label: t('company'), value: current.company },
    ...customFields.map((field) => ({
      key: field.id,
      label: field.field_name,
      value: data?.customValues[field.id],
    })),
    {
      key: 'firstSeen',
      label: t('firstSeen'),
      value: current.created_at ? format.dateTime(new Date(current.created_at), { dateStyle: 'medium' }) : null,
    },
  ];
  const copyValue = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1500);
    } catch {
      setError(t('copyError'));
    }
  };
  /** "3h ago" within a week, then "Dec 5, 5:00 PM". */
  const friendlyTime = (iso: string) => {
    const at = new Date(iso);
    return now.getTime() - at.getTime() < 7 * 24 * 3600 * 1000
      ? format.relativeTime(at, now)
      : format.dateTime(at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  const filledRows = detailRows.filter((row) => row.value);
  const visibleRows = showAllFields ? detailRows : filledRows;
  return (
    <aside
      aria-label={t('contactDetails')}
      data-support-redact=""
      data-support-area="inbox.contact-sidebar"
      className="studio-contact-panel border-border bg-card flex h-full w-[280px] flex-col border-s"
    >
      <ScrollArea className="min-h-0 flex-1">
        <div className="studio-panel-body pb-5">
          {/* Who this is: a centred profile card; the panel tools float in its corners and quick actions sit under the name. */}
          <div className="relative px-4 pt-5 pb-4" data-support-area="inbox.contact-sidebar.profile">
            {onCollapse && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={tThread('hideContactPanel')}
                title={tThread('hideContactPanel')}
                disabled={busy}
                onClick={onCollapse}
                className="text-muted-foreground absolute top-2 start-2"
              >
                <ChevronRight className="size-4 rtl:-scale-x-100" />
              </Button>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('refresh')}
              title={t('refresh')}
              disabled={loading || busy}
              onClick={refreshAll}
              className="text-muted-foreground absolute top-2 end-2"
            >
              <RefreshCw className={cn('size-4', loading && 'animate-spin')} />
            </Button>
            <div className="flex min-w-0 flex-col items-center text-center">
              <div
                className={cn(
                  'relative flex size-16 shrink-0 items-center justify-center rounded-full text-[20px] font-semibold shadow-sm',
                  avatarTone(current.name || handle || visitorName)
                )}
              >
                <ContactPhoto src={current.avatar_url} className="size-16 rounded-full object-cover" fallback={initials(safeName(current.name) || handle || visitorName)} />
                <ChannelGlyph channel={channel} className="ring-card absolute -end-0.5 -bottom-0.5 size-[22px] ring-[3px]" />
              </div>
              <h3 className="mt-3 max-w-full truncate text-[16px] leading-6 font-semibold tracking-[-0.015em]">
                <Bdi>{safeName(current.name) || handle || visitorName}</Bdi>
              </h3>
              {/* An Instagram-only contact has no phone or WhatsApp handle. */}
              {!handle ? null : handleMasked ? (
                <span className="text-muted-foreground inline-flex max-w-full text-[13px] break-all"><Ltr>{handle}</Ltr></span>
              ) : (
                <button
                  className="text-muted-foreground hover:text-foreground group inline-flex max-w-full items-center gap-1.5 text-[13px] tabular-nums transition-colors duration-150"
                  aria-label={t('copyPhone')}
                  title={t('copyPhone')}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(handle);
                      setCopied(true);
                    } catch {
                      setError(t('copyError'));
                    }
                  }}
                >
                  <span className="break-all"><Ltr>{handle}</Ltr></span>
                  {copied ? <Check className="size-3 shrink-0" /> : <Copy className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-60 group-focus-visible:opacity-60" />}
                </button>
              )}
              {!isMessenger && current.phone && current.wa_username ? (
                <span className="text-muted-foreground max-w-full truncate text-[13px]" title={t('whatsappUsername')}>
                  <Ltr>{`@${current.wa_username}`}</Ltr>
                </span>
              ) : null}
              {/* The channel and its number or account, as one quiet pill. */}
              <span
                data-panel-section="channel"
                className="bg-muted text-muted-foreground mt-2 inline-flex h-6 max-w-full min-w-0 items-center rounded-full px-2.5 text-[11px] font-medium"
              >
                <span className="sr-only">{t('channel')}: </span>
                <span className="truncate">{tChannel(channel)}</span>
                {accountBadge}
              </span>
              {/* When the last message came (either channel); the exact date on hover. */}
              {lastMessageAt && (
                <span
                  data-panel-last-message
                  title={format.dateTime(new Date(lastMessageAt), { dateStyle: 'medium', timeStyle: 'short' })}
                  className="text-muted-foreground mt-2 inline-flex items-center gap-1 text-[12px]"
                >
                  <Clock className="size-3 shrink-0" aria-hidden />
                  {tList('lastMessageAt', { time: format.relativeTime(new Date(lastMessageAt), now) })}
                </span>
              )}
              {/* Started from an ad; renders nothing otherwise. */}
              {conversationId && channel !== 'instagram' && (
                <span className="mt-2 inline-flex max-w-full empty:hidden"><AdReferralBadge conversationId={conversationId} lastMessageAt={lastMessageAt} /></span>
              )}
              {/* v1.3-j: the tracked chat link or QR code this chat came from; renders nothing otherwise. */}
              {conversationId && channel !== 'instagram' && chatSourceTrackingUiEnabled() && (
                <span className="mt-2 inline-flex max-w-full empty:hidden"><ChatSourceBadge conversationId={conversationId} /></span>
              )}
              {/* v2.0-c: permission to call; renders nothing while outbound calling is off. */}
              {conversationId && <CallPermissionPanel conversationId={conversationId} channel={channel} />}
            </div>
            {/* Quick actions, one tap each. */}
            <div className="mt-4 flex items-center justify-center gap-2">
              <Link
                href={`/contacts/${encodeURIComponent(contact.id)}`}
                className="bg-muted hover:bg-muted/70 text-foreground inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg text-[12px] font-semibold transition-colors duration-150"
              >
                <UserRound className="size-3.5" aria-hidden />
                {t('viewContact')}
              </Link>
            </div>
          </div>
          {error && (
            <div role="alert" className="border-destructive/40 text-destructive mx-4 mb-3 rounded-lg border p-3 text-xs">
              {error}
              <button className="ms-2 underline" onClick={refreshAll}>
                {t('retry')}
              </button>
            </div>
          )}
          {/* The panel's sections in outline while they load. */}
          {loading && !data && (
            <div role="status" aria-label={t('loading')} className="space-y-2 px-4 pb-3">
              {[0, 1, 2, 3].map((row) => (
                <div key={row} className="bg-muted h-9 animate-pulse rounded-lg motion-reduce:animate-none" />
              ))}
            </div>
          )}
          {data && (
            <>
              <AiSuggestionsCard key={`ai-${contact.id}`} contactId={contact.id} compact className="px-4 pb-3"
                refreshToken={`${panelToken}-${change?.seq ?? 0}`}
                onUsed={() => void reload().then((next) => { if (next) onUpdated?.({ ...next.contact, tags: next.tags }); })} />
              {/* Status: WhatsApp opt-in and automation as two rows of one inset card, each with
                  its since/until line and its action. An Instagram chat shows its own
                  subscription under Instagram facts; Messenger has no opt-in,
                  and automation only while flows and the AI may answer there (v2.3-g). */}
              {(!isMessenger || workspaceChannels?.messenger?.automation) && (channel !== 'instagram' || conversationId) && (
                <section data-panel-section="status" aria-label={t('status')} className="!py-2.5" data-support-area="inbox.contact-sidebar.status">
                  <div data-panel-card className="bg-card ring-border/80 divide-border/70 divide-y overflow-hidden rounded-xl ring-1 [&>*]:px-3 [&>*]:py-1.5">
                  {channel === 'whatsapp' && <ConsentSection
                    contact={current}
                    canEdit={canEditContact}
                    onChanged={(fields) => {
                      setData((prev) => (prev ? { ...prev, contact: { ...prev.contact, ...fields } } : prev));
                      onUpdated?.({ ...current, ...fields, tags: data.tags });
                    }}
                  />}
                  {conversationId && (
                    <BotPauseControl key={pauseKey ?? conversationId} conversationId={conversationId} paused={botPaused} />
                  )}
                  </div>
                </section>
              )}
              {channel === 'instagram' && <InstagramFacts contactId={contact.id} refreshToken={panelToken} />}
              {channel === 'webchat' && conversationId && <WebsiteVisitSection key={`visit-${conversationId}`} conversationId={conversationId} refreshToken={panelToken} />}
              <div aria-hidden className="studio-panel-gap" />
              {conversationId && !isMessenger && (
                <KhagaSection
                  key={`khaga-${conversationId}`}
                  conversationId={conversationId}
                  refreshToken={panelToken}
                  canSummarize={canSendMessages && !!assist?.summary.ok}
                  summaryClassName={summaryClass}
                />
              )}
              {/* The cards a member can move (LAYOUT_CARDS, inbox-layout.ts); below, their standard order. */}
              <OrderedCards order={cardOrder}>
              <Fragment key="tags">
              <div aria-hidden className="studio-panel-gap" />
              {/* Tags: the contact's tags as chips; + opens the picker below them (like Labels). */}
              <details data-panel-section="tags" data-support-area="inbox.contact-sidebar.tags" open={tagsOpen} onToggle={(event) => setTagsOpen(event.currentTarget.open)}>
                <summary className={summaryClass}>
                  <PanelIcon icon={Tag} tone="blue" />
                  <h3>{t('tags')}</h3>
                  {data.tags.length > 0 && <span className={countClass}>{data.tags.length}</span>}
                  <span className="flex-1" />
                  {canEditContact && (
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t('manageTags')}
                      title={t('manageTags')}
                      aria-expanded={pickingTags}
                      onClick={(event) => {
                        event.preventDefault();
                        setTagsOpen(true);
                        setPickingTags((v) => !v);
                      }}
                      className="text-muted-foreground"
                    >
                      <Plus className="size-4" aria-hidden />
                    </Button>
                  )}
                </summary>
                <div className="space-y-2">
                  {data.tags.length > 0 ? (
                    <ul className="flex flex-wrap gap-1.5">
                      {data.tags.map((tag) => (
                        <li
                          key={tag.id}
                          title={tagHint(tag)}
                          className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium"
                          style={{ backgroundColor: `${tag.color}1f`, color: `color-mix(in srgb, ${tag.color} 55%, var(--foreground))` }}
                        >
                          <TagMark tag={tag} className="size-1.5" />
                          <span className="max-w-32 truncate"><Bdi>{tag.name}</Bdi></span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    !pickingTags && (
                      <p className="text-muted-foreground text-xs">
                        {t('emptyTags')}
                        {canEditContact && (
                          <>
                            {' · '}
                            <button type="button" onClick={() => setPickingTags(true)} className="text-primary font-medium hover:underline">
                              {t('emptyAdd')}
                            </button>
                          </>
                        )}
                      </p>
                    )
                  )}
                  {canEditContact && pickingTags && (
                    <div className="border-border space-y-2 rounded-xl border p-2">
                      {lists && !lists.availableTags.length ? (
                        !canAdminContact && <p className="text-muted-foreground text-xs">{t('noAvailableTags')}</p>
                      ) : (
                        <ul className="flex flex-wrap gap-1.5">
                          {(lists?.availableTags ?? []).map((tag) => {
                            const selected = data.tags.some((item) => item.id === tag.id);
                            return (
                              <li key={tag.id}>
                                <button
                                  type="button"
                                  aria-pressed={selected}
                                  disabled={disabled}
                                  className={cn(
                                    'focus-visible:ring-ring inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs outline-none transition-colors duration-150 focus-visible:ring-2 disabled:opacity-50',
                                    selected ? 'border-primary/40 bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:bg-muted'
                                  )}
                                  onClick={() =>
                                    void mutate(() =>
                                      selected ? deleteContactTag(contact.id, tag.id) : addContactTag(contact.id, tag.id)
                                    )
                                  }
                                >
                                  <TagMark tag={tag} />
                                  <span className="max-w-32 truncate"><Bdi>{tag.name}</Bdi></span>
                                  {selected && <Check className="size-3" aria-hidden />}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      {canAdminContact && <NewTagForm key={contact.id} disabled={disabled} onCreate={createTag} />}
                    </div>
                  )}
                </div>
              </details>
              {conversationId && folders && (
                <LabelPicker conversationId={conversationId} folders={folders} topicsOn={topics} canEdit={canSendMessages} canDelete={canEditSettings} />
              )}
              </Fragment>
              <Fragment key="details">
              <div aria-hidden className="studio-panel-gap" />
              {/* Details: the contact's fields as a quiet list with hairlines; the header's pencil edits them. */}
              <details data-panel-section="details" data-support-area="inbox.contact-sidebar.details" open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
                <summary className={summaryClass}>
                  <PanelIcon icon={IdCard} tone="slate" />
                  <h3>{t('details')}</h3>
                  <span className="flex-1" />
                  {canEditContact && !editing && (
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t('editDetails')}
                      title={t('editDetails')}
                      disabled={busy}
                      onClick={(event) => {
                        event.preventDefault();
                        setDetailsOpen(true);
                        setBasics({ name: current.name ?? '', email: current.email ?? '', company: current.company ?? '' });
                        setValues(data.customValues);
                        setEditing(true);
                      }}
                      className="text-muted-foreground"
                    >
                      <Pencil className="size-3.5" aria-hidden />
                    </Button>
                  )}
                </summary>
                {editing ? (
                  <form
                    className="space-y-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void mutate(async () => {
                        await saveContactBasics(contact.id, basics);
                        for (const field of customFields)
                          if ((values[field.id] ?? '') !== (data.customValues[field.id] ?? ''))
                            await saveContactField(contact.id, field.id, values[field.id] ?? '');
                        setEditing(false);
                      });
                    }}
                  >
                    {(['name', 'email', 'company'] as const).map((key) => (
                      <label key={key} className="block space-y-1 text-xs">
                        {t(key)}
                        <input
                          type={key === 'email' ? 'email' : 'text'}
                          maxLength={key === 'email' ? 254 : 255}
                          className={inputClass}
                          value={basics[key]}
                          disabled={busy}
                          onChange={(e) => setBasics((prev) => ({ ...prev, [key]: e.target.value }))}
                        />
                      </label>
                    ))}
                    {customFields.map((field) => (
                      <label key={field.id} className="block space-y-1 text-xs">
                        {field.field_name}
                        <input
                          className={inputClass}
                          maxLength={10000}
                          value={values[field.id] ?? ''}
                          disabled={busy}
                          onChange={(e) => setValues((prev) => ({ ...prev, [field.id]: e.target.value }))}
                        />
                      </label>
                    ))}
                    <div className="flex gap-2">
                      <Button size="sm" type="submit" disabled={disabled}>
                        {t('save')}
                      </Button>
                      <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
                        {t('cancel')}
                      </Button>
                      {!addressExists && canAdminContact && (
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() =>
                            void mutate(async () => {
                              if (!accountId || !user) throw new Error(t('saveError'));
                              await createAddressField({ accountId, userId: user.id });
                              setLists(await loadWorkspaceLists(accountId, { fresh: true }));
                            })
                          }
                          className="text-primary ms-auto inline-flex items-center gap-1 text-[12px] font-semibold hover:underline disabled:opacity-50"
                        >
                          <Plus className="size-3.5" aria-hidden />
                          {t('addAddress')}
                        </button>
                      )}
                    </div>
                  </form>
                ) : (
                  // The same inset card as the record lists: one hairline row per field, then "N more fields".
                  <div data-panel-card className="bg-card ring-border/80 overflow-hidden rounded-xl ring-1">
                    <dl className="divide-border/70 divide-y px-3 text-[13px]">
                      {visibleRows.map((row) => (
                        <div key={row.key} className="group/row flex min-h-10 items-center gap-3 py-2">
                          <dt className="text-muted-foreground max-w-28 shrink-0 text-[12px] break-words">{row.label}</dt>
                          <dd className={cn('min-w-0 flex-1 text-end font-medium break-words whitespace-pre-wrap', !row.value && 'text-muted-foreground/70 font-normal')}>
                            {row.value ? (row.key === 'phone' || row.key === 'email' ? <Ltr>{row.value}</Ltr> : <Bdi>{row.value}</Bdi>) : t('notSet')}
                          </dd>
                          {/* Phone and email copy with one tap (hover shows the button). */}
                          {row.value && (row.key === 'phone' || row.key === 'email') && !row.value.includes(MASK_CHAR) && (
                            <button
                              type="button"
                              aria-label={t('copyValue', { field: row.label })}
                              title={t('copyValue', { field: row.label })}
                              onClick={() => void copyValue(row.key, row.value!)}
                              className="text-muted-foreground hover:text-foreground -me-1 grid size-6 shrink-0 place-items-center rounded-md opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
                            >
                              {copiedKey === row.key ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                            </button>
                          )}
                        </div>
                      ))}
                    </dl>
                    {/* Empty fields stay hidden until asked for. */}
                    {filledRows.length < detailRows.length && (
                      <button
                        type="button"
                        aria-expanded={showAllFields}
                        onClick={() => setShowAllFields((v) => !v)}
                        className="text-primary hover:bg-muted/50 border-border/70 flex h-9 w-full items-center gap-1 border-t px-3 text-[12px] font-semibold transition-colors duration-150"
                      >
                        <span className="flex-1 text-start">
                          {showAllFields ? t('fewerFields') : t('moreFields', { count: detailRows.length - filledRows.length })}
                        </span>
                        <ChevronRight className={cn('size-3.5 opacity-70 transition-transform duration-150 rtl:-scale-x-100', showAllFields && '-rotate-90 rtl:rotate-90')} aria-hidden />
                      </button>
                    )}
                  </div>
                )}
              </details>
              </Fragment>
              <Fragment key="notes">
              <div aria-hidden className="studio-panel-gap" />
              {/* Notes: one field with a send arrow, then the notes newest first with how long ago. */}
              <details data-panel-section="notes" data-support-area="inbox.contact-sidebar.notes" open={notesOpen} onToggle={(event) => setNotesOpen(event.currentTarget.open)}>
                <summary className={summaryClass}>
                  <PanelIcon icon={StickyNote} tone="amber" />
                  <h3>{t('notes')}</h3>
                  {data.notes.length > 0 && <span className={countClass}>{data.notes.length}</span>}
                  <span className="flex-1" />
                  {canEditContact && (
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t('addNote')}
                      title={t('addNote')}
                      onClick={(event) => {
                        event.preventDefault();
                        setNotesOpen(true);
                        requestAnimationFrame(() => noteRef.current?.focus());
                      }}
                      className="text-muted-foreground"
                    >
                      <Plus className="size-4" aria-hidden />
                    </Button>
                  )}
                </summary>
                <div className="space-y-2">
                  {canEditContact && (
                    <form
                      className="border-border bg-card focus-within:border-ring/60 focus-within:ring-ring/20 flex items-end gap-1 rounded-xl border py-1 pe-1 ps-3 transition-shadow duration-150 focus-within:ring-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (!newNote.trim()) return;
                        void mutate(async () => {
                          if (!accountId || !user) throw new Error(t('saveError'));
                          const result = await createClient().from('contact_notes').insert({
                            contact_id: contact.id,
                            account_id: accountId,
                            user_id: user.id,
                            note_text: newNote.trim(),
                          });
                          if (result.error) throw new Error(result.error.message);
                          setNewNote('');
                        });
                      }}
                    >
                      <textarea
                        ref={noteRef}
                        className="customer-text placeholder:text-muted-foreground max-h-32 min-h-7 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 outline-none disabled:opacity-60"
                        aria-label={t('addNotePlaceholder')}
                        placeholder={t('addNotePlaceholder')}
                        maxLength={10000}
                        rows={1}
                        value={newNote}
                        disabled={busy}
                        onChange={(e) => setNewNote(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            e.currentTarget.form?.requestSubmit();
                          }
                        }}
                      />
                      <button
                        type="submit"
                        aria-label={t('addNote')}
                        title={t('addNote')}
                        disabled={disabled || !newNote.trim()}
                        className="bg-primary text-primary-foreground grid size-7 shrink-0 place-items-center rounded-lg transition-opacity duration-150 disabled:opacity-30"
                      >
                        <ArrowUp className="size-4" aria-hidden />
                      </button>
                    </form>
                  )}
                  {data.notes.length > 0 ? (
                    <ul className="space-y-1.5">
                      {data.notes.map((note) => (
                        <li key={note.id} className="rounded-xl bg-amber-500/[0.07] px-3 py-2 text-[13px] ring-1 ring-amber-500/15 dark:bg-amber-400/[0.06]">
                          <p className="customer-text text-foreground break-words whitespace-pre-wrap">{note.note_text}</p>
                          <p className="text-muted-foreground mt-1 text-[11px]">
                            {note.user_id === user?.id ? `${t('you')} · ` : ''}
                            <time dateTime={note.created_at} title={format.dateTime(new Date(note.created_at), { dateStyle: 'medium', timeStyle: 'short' })}>
                              {friendlyTime(note.created_at)}
                            </time>
                          </p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    !canEditContact && <p className="text-muted-foreground text-xs">{t('emptyNotes')}</p>
                  )}
                </div>
              </details>
              </Fragment>
              {tasksOn && isOpen('/tasks') && (
                <Fragment key="tasks">
                  <div aria-hidden className="studio-panel-gap" />
                  <details data-panel-section="tasks" data-support-area="inbox.contact-sidebar.tasks">
                    <summary className={summaryClass}>
                      <PanelIcon icon={ListChecks} tone="blue" />
                      <h3>{t('tasks')}</h3>
                      {!!openTasks && <span className={countClass}>{leadTaskCount(openTasks)}</span>}
                    </summary>
                    <LeadTasks key={contact.id} filter={{ contactId: contact.id }} canWrite={canTask} onCount={setOpenTasks}
                      link={conversationId ? { conversation_id: conversationId } : { contact_id: contact.id }} />
                  </details>
                </Fragment>
              )}
              {ticketsOn && isOpen('/tickets') && (
                <Fragment key="tickets">
                  <div aria-hidden className="studio-panel-gap" />
                  <details data-panel-section="tickets" data-support-area="inbox.contact-sidebar.tickets">
                    <summary className={summaryClass}>
                      <PanelIcon icon={Ticket} tone="blue" />
                      <h3>{tTickets('title')}</h3>
                      {!!openTickets && <span className={countClass} title={tTickets('openCount', { count: openTickets })}>{ticketCount(openTickets)}</span>}
                    </summary>
                    <ContactTickets key={contact.id} contactId={contact.id} conversationId={conversationId ?? null} canWrite={canTask}
                      onCount={setOpenTickets} />
                  </details>
                </Fragment>
              )}
              <Fragment key="shop">
              <div aria-hidden className="studio-panel-gap" />
              {summary ? (
                <SidebarCommerce
                  contactId={contact.id}
                  summary={summary}
                  stagePicker={<AreaScope area="deals"><LeadStageSection key={`${contact.id}|${panelToken}`} contactId={contact.id} embedded /></AreaScope>}
                />
              ) : (
                <div aria-hidden className="mt-3 space-y-2">
                  <div className="bg-muted h-9 animate-pulse rounded-lg" />
                  <div className="bg-muted h-9 animate-pulse rounded-lg" />
                </div>
              )}
              </Fragment>
              {/* v2.1-h: the linked CRM record; renders nothing unless a CRM is switched on and connected. */}
              <Fragment key="crm"><CrmSection key={contact.id} contactId={contact.id} refreshToken={panelToken} variant="panel" proposals={crmProposals} isAdmin={canEditSettings} /></Fragment>
              <AreaScope key="appointments" area="appointments"><ContactAppointmentsCard contactId={contact.id} conversationId={conversationId} contactName={contact.name} compact /></AreaScope>
              {/* The chat's history moves with the flow answers. */}
              <Fragment key="flow_answers">
              <div aria-hidden className="studio-panel-gap" />
              {conversationId && (
                <HandlingHistory conversationId={conversationId} refreshToken={`${panelToken}|${handlingKey ?? ''}`} />
              )}
              <details>
                <summary className={summaryClass}>
                  <PanelIcon icon={Workflow} tone="green" />
                  <h3 title={t('flowAnswersHint')}>{t('flowAnswers')}</h3>
                </summary>
                {data.flowRuns
                  .filter((run) => flowAnswers(run.vars).length)
                  .map((run, index) => (
                    <details key={run.id} open={index === 0} className="group/run bg-muted/40 mt-2 rounded-xl px-3 py-2.5 text-xs first:mt-0">
                      <summary className="flex cursor-pointer items-center gap-2">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium">{data.flowNames[run.flow_id] || t('flow')}</span>
                          <span className="text-muted-foreground block text-[11px]">
                            {friendlyTime(run.last_advanced_at)}
                          </span>
                        </span>
                        <ChevronRight className="text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 group-open/run:rotate-90 rtl:-scale-x-100 rtl:group-open/run:-rotate-90" aria-hidden />
                      </summary>
                      <dl className="border-border mt-2 space-y-2 border-t pt-2">
                        {flowAnswers(run.vars).map((answer) => (
                          <div key={answer.key}>
                            <dt className="font-medium break-words">{answer.key}</dt>
                            <dd className="customer-text text-muted-foreground break-words whitespace-pre-wrap">{answer.value}</dd>
                          </div>
                        ))}
                      </dl>
                    </details>
                  ))}
                {!data.flowRuns.some((run) => flowAnswers(run.vars).length) && (
                  <p className="text-muted-foreground text-xs">{t('noFlowAnswers')}</p>
                )}
              </details>
              </Fragment>
              </OrderedCards>
            </>
          )}
        </div>
      </ScrollArea>
    </aside>
  );
}
