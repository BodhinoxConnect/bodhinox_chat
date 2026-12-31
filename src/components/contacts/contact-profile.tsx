'use client';

// The full-page contact profile (/contacts/[id]), laid out like a card in Apple's
// Contacts. Header: who it is, their labels, Message, Edit and More (copy,
// export, block, delete). Left: Details and Custom fields that save one field at
// a time as they are edited, Notes and the Timeline. Right: Messaging consent per
// channel (plus Instagram identities), the contact's Conversations, Orders and Deals. Keeps every capability of the old
// side panel: consent, erase, send a template, deals, tags, notes, custom fields.
import { isOrderStatus } from '@/lib/commerce/order-format';
import { orderRef } from '@/lib/commerce/order-state';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useFeature } from '@/hooks/use-feature';
import {
  Archive, ArchiveRestore, ChevronLeft, Ban, Check, Copy, Download, Loader2, MessageSquare, MessageSquareText, MoreHorizontal, Pencil, Plus, Send, ShoppingBag, Tag as TagIcon,
  Trash2, UserRound, X, Inbox, FileText, Upload, CircleDot, CalendarDays, GitBranch,
} from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { GROUP_SURFACE, ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { GroupedListRow, groupedControl } from '@/components/ui/grouped-list';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { TemplatePicker, type TemplateSendValues } from '@/components/inbox/template-picker';
import { reportTemplateUsed } from '@/components/inbox/template-state';
import { ConversationAccountBadge } from '@/components/instagram/conversation-account';
import { useInstagramAccounts } from '@/components/instagram/use-instagram-accounts';
import { ConversationNumberBadge } from '@/components/settings/numbers/conversation-number';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { authFetch } from '@/lib/auth/client';
import { DELETED_PREVIEW } from '@/lib/inbox/deleted-message';
import { HIDDEN_PREVIEW } from '@/lib/inbox/hidden-message';
import { createClient } from '@/lib/data/client';
import { addContactTag, deleteContactTag } from '@/lib/contacts/tag-api';
import { formatCurrency } from '@/lib/currency';
import { formatMoney } from '@/lib/format/money';
import { conversationChannelOf, conversationInboxPath } from '@/lib/inbox/inbox-scope';
import { MASK_CHAR } from '@/lib/inbox/masking';
import { planAllows, usePlan } from '@/lib/billing/client';
import { SMS_OPT_OUT_LOCK_DAYS, smsCampaignsUiEnabled } from '@/lib/sms/config';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { contactHandle } from '@/lib/whatsapp/wa-identity';
import { ConsentHistory } from '@/components/inbox/consent';
import { cn } from '@/lib/utils';
import { Bdi } from '@/components/ui/bdi';
import { safeName } from '@/lib/ui/bidi';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import type { ContactOverview, TimelineEvent } from '@/lib/contacts/profile';
import type { Channel, Contact, ContactNote, Deal, MessageTemplate, Tag } from '@/types';
import CrmSection from '@/components/inbox/crm-section';
import { AiSuggestionsCard } from './ai-suggestions-card';
import { ArchivedBar, useArchiveContact } from './archive-contact';
import { ContactForm } from './contact-form';
import { ContactIdentities } from './contact-identities';
import { InstagramFacts } from './instagram-facts';
import { TagMark, useTagHint } from './tag-mark';
import { ContactAddresses } from './contact-addresses';
import { ContactPayments } from './contact-payments';
import { ActivityPill, ActivityStatsBlock, ActivityTitle } from './activity-stats';
import { useContactSummary } from './contact-shop-stats';
import { ShopStatsBlock } from './shop-stats';
import { ContactTimeline } from './contact-timeline';
import { aiMoveText } from '@/components/pipelines/ai-moves';
import { ActivityRow, AskWindow, EmptyLine, FieldRow, MoreRow, ProfileSection, ROW_CONTROL } from './profile-section';
import { ContactAppointmentsCard } from '@/components/appointments/contact-appointments-card';
import { bookingTimelineEvent } from '@/lib/appointments/contact-bookings';
import { CustomFieldInput } from './custom-field-input';
import { OptionSelect } from '@/components/ui/option-select';
import { EmptyState } from '@/components/ui/empty-state';
import { PageLoading } from '@/components/ui/page-loading';
import { downloadContactsCsv, memberName, saveContactField, useContactMembers, useCustomFields } from './contacts-client';
import { formatDay, formatLastSeen, formatWhen } from './format';

const TIMELINE_PREVIEW = 5;

type DetailKey = 'name' | 'phone' | 'email' | 'company' | 'city';
/** The brand name of a chat's channel. */
const chatName = (channel: unknown, webchat: string) => (channel === 'instagram' ? 'Instagram' : channel === 'messenger' ? 'Messenger' : channel === 'webchat' ? webchat : 'WhatsApp');
const DETAIL_KEYS: DetailKey[] = ['name', 'phone', 'email', 'company', 'city'];

/**
 * One contact's profile. Full page at /contacts/[id]; `embedded` is the Contacts screen's right-hand panel
 * (no back link, one column, the panel scrolls). `onChanged` tells the list a row changed or went away.
 */
export function ContactProfile({ contactId, shopStats = false, embedded = false, onChanged }: {
  contactId: string;
  /** CONTACT_SHOP_STATS_ENABLED, read on the server; off, the shop figures are never requested. */
  shopStats?: boolean;
  embedded?: boolean;
  onChanged?: () => void;
}) {
  const t = useTranslations('Contacts.redesign');
  const tp = useTranslations('Contacts.page');
  const tArchive = useTranslations('Contacts.archive');
  const tMoves = useTranslations('Pipelines.aiMoves');
  const tl = useTranslations('Inbox.conversationList');
  const td = useTranslations('Contacts.detailView');
  const tChannel = useTranslations('Inbox.channel');
  const tOrder = useTranslations('Commerce.orders.statuses');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const router = useRouter();
  const searchParams = useSearchParams();
  const db = createClient();
  const { accountId, defaultCurrency } = useAuth();
  const archiveContact = useArchiveContact();
  const canEdit = useCan('send-messages');
  const canEditSettings = useCan('edit-settings');
  const tagHint = useTagHint();
  // v3.2-a: parts of this page that belong to other areas.
  const { isOpen } = useAreaAccess();
  const canShop = useCan('send-messages', 'shop');
  const canMessage = useCan('send-messages', 'chats');
  const plan = usePlan();
  const canExport = useFeature('contacts.export') && canEditSettings && planAllows(plan, 'contact_export');
  const members = useContactMembers();
  const { fields: customFields } = useCustomFields();
  const { data: channels } = useWorkspaceChannels();
  const enabledChannels: Channel[] = useMemo(() => (channels?.enabled ?? ['whatsapp']) as Channel[], [channels]);
  // Which number / Instagram account each conversation is on (badges with 2+ of a kind only).
  const { numbers: whatsappNumbers } = useWhatsAppNumbers();
  const igAccounts = useInstagramAccounts();

  const [contact, setContact] = useState<Contact | null>(null);
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState<Record<DetailKey, string>>({ name: '', phone: '', email: '', company: '', city: '' });
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<DetailKey | 'owner', string>>>({});
  const [overview, setOverview] = useState<ContactOverview | null>(null);
  const showShopStats = shopStats && canShop;
  const showActivity = overview?.contact_tools === true;
  const summary = useContactSummary(contactId, showShopStats || showActivity);
  const [allTags, setAllTags] = useState<Tag[]>([]);
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [savingTag, setSavingTag] = useState(false);
  const [notes, setNotes] = useState<ContactNote[]>([]);
  const [newNote, setNewNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [noteToDelete, setNoteToDelete] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [savedValues, setSavedValues] = useState<Record<string, string>>({});
  const [valueErrors, setValueErrors] = useState<Record<string, string>>({});
  const [deals, setDeals] = useState<Deal[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [savingConsent, setSavingConsent] = useState<string | null>(null);
  const [optInAsk, setOptInAsk] = useState(false);
  const [smsAsk, setSmsAsk] = useState<'opted_in' | 'opted_out' | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [igOnlyOpen, setIgOnlyOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /** Goes up when the contact changes here, for the AI suggestions: they show the value it has now. */
  const [changes, setChanges] = useState(0);
  const messageAsked = useRef(false);

  const phoneMasked = !!contact?.phone?.includes(MASK_CHAR);

  const loadContact = useCallback(async () => {
    const { data } = await db.from('contacts').select('*').eq('id', contactId).maybeSingle();
    if (!data) {
      setMissing(true);
      return;
    }
    const row = data as Contact;
    setContact(row);
    setDraft({ name: row.name ?? '', phone: row.phone ?? '', email: row.email ?? '', company: row.company ?? '', city: row.city ?? '' });
  }, [contactId, db]);

  const loadOverview = useCallback(async () => {
    const res = await authFetch(`/api/contacts/${encodeURIComponent(contactId)}`, { cache: 'no-store' }).catch(() => null);
    if (res?.ok) {
      const body = (await res.json()) as ContactOverview;
      setOverview(body);
      return body;
    }
    return null;
  }, [contactId]);

  const loadTags = useCallback(async () => {
    const [tags, links] = await Promise.all([
      db.from('tags').select('*').order('name'),
      db.from('contact_tags').select('tag_id').eq('contact_id', contactId),
    ]);
    setAllTags((tags.data ?? []) as Tag[]);
    setTagIds((links.data ?? []).map((l: { tag_id: string }) => l.tag_id));
  }, [contactId, db]);

  const loadNotes = useCallback(async () => {
    const { data } = await db.from('contact_notes').select('*').eq('contact_id', contactId).order('created_at', { ascending: false });
    setNotes((data ?? []) as ContactNote[]);
  }, [contactId, db]);

  const loadValues = useCallback(async () => {
    const { data } = await db.from('contact_custom_values').select('*').eq('contact_id', contactId);
    const map: Record<string, string> = {};
    (data ?? []).forEach((v: { custom_field_id: string; value?: string | null }) => {
      map[v.custom_field_id] = v.value ?? '';
    });
    setValues(map);
    setSavedValues(map);
  }, [contactId, db]);

  const loadDeals = useCallback(async () => {
    const { data } = await db.from('deals').select('*, stage:pipeline_stages(*)').eq('contact_id', contactId).order('created_at', { ascending: false });
    setDeals((data ?? []) as Deal[]);
  }, [contactId, db]);

  useEffect(() => {
    void loadContact();
    void loadOverview();
    void loadTags();
    void loadNotes();
    void loadValues();
    void loadDeals();
  }, [loadContact, loadOverview, loadTags, loadNotes, loadValues, loadDeals]);

  const refreshAfterChange = useCallback(() => {
    setChanges((n) => n + 1);
    void loadOverview();
    onChanged?.();
  }, [loadOverview, onChanged]);

  const errorText = (code: string) => {
    const known = ['too_long', 'invalid_email', 'invalid_phone', 'duplicate_phone', 'phone_masked', 'phone_required', 'not_member',
      'not_a_number', 'not_a_date', 'not_a_choice', 'field_not_found'];
    return known.includes(code) ? t(`profile.errors.${code}`) : t('profile.errors.failed');
  };

  async function saveDetail(key: DetailKey) {
    if (!contact || !canEdit) return;
    const value = draft[key].trim();
    if (value === (contact[key] ?? '')) return;
    if (key === 'phone' && phoneMasked) return;
    setFieldErrors((prev) => ({ ...prev, [key]: undefined }));
    const saved = await saveContactField(contact.id, { field: key, value });
    if (!saved.ok) {
      setFieldErrors((prev) => ({ ...prev, [key]: errorText(saved.code) }));
      return;
    }
    const row = saved.data.contact as Partial<Contact>;
    setContact((prev) => (prev ? { ...prev, ...row } : prev));
    setDraft((prev) => ({ ...prev, [key]: (row[key] as string | null | undefined) ?? '' }));
    toast.success(t('profile.saved'));
    refreshAfterChange();
  }

  async function saveOwner(ownerId: string) {
    if (!contact) return;
    setFieldErrors((prev) => ({ ...prev, owner: undefined }));
    const saved = await saveContactField(contact.id, { field: 'owner_id', value: ownerId });
    if (!saved.ok) {
      setFieldErrors((prev) => ({ ...prev, owner: errorText(saved.code) }));
      return;
    }
    setContact((prev) => (prev ? { ...prev, owner_id: ownerId || null } : prev));
    toast.success(t('profile.saved'));
    refreshAfterChange();
  }

  async function saveValue(fieldId: string, value: string) {
    if (!contact || !canEdit) return;
    if (value.trim() === (savedValues[fieldId] ?? '')) return;
    setValueErrors((prev) => ({ ...prev, [fieldId]: '' }));
    const saved = await saveContactField(contact.id, { customFieldId: fieldId, value });
    if (!saved.ok) {
      setValueErrors((prev) => ({ ...prev, [fieldId]: errorText(saved.code) }));
      return;
    }
    const stored = String(saved.data.value ?? '');
    setValues((prev) => ({ ...prev, [fieldId]: stored }));
    setSavedValues((prev) => ({ ...prev, [fieldId]: stored }));
    toast.success(t('profile.saved'));
    refreshAfterChange();
  }

  async function setBlocked(on: boolean) {
    if (!contact) return;
    const saved = await saveContactField(contact.id, { field: 'blocked', value: on });
    if (!saved.ok) {
      toast.error(td('toastUpdateFailed'));
      return;
    }
    const row = saved.data.contact as Partial<Contact>;
    setContact((prev) => (prev ? { ...prev, blocked_at: row.blocked_at ?? null } : prev));
    toast.success(on ? t('profile.blockedToast', { name: firstName }) : t('profile.unblockedToast', { name: firstName }));
    refreshAfterChange();
  }

  async function setArchived(on: boolean) {
    if (!contact) return;
    const row = await archiveContact(contact.id, on);
    if (!row) return;
    setContact((prev) => (prev ? { ...prev, ...row } : prev));
    refreshAfterChange();
  }

  async function setConsent(channel: 'whatsapp' | 'instagram' | 'sms', state: 'opted_in' | 'opted_out' | 'cleared') {
    if (!contact) return;
    setSavingConsent(channel);
    const res = await authFetch(`/api/contacts/${encodeURIComponent(contact.id)}/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state, channel }),
    }).catch(() => null);
    setSavingConsent(null);
    if (channel === 'sms' && res?.status === 409) {
      toast.error(t('profile.consent.smsLocked', { days: SMS_OPT_OUT_LOCK_DAYS }));
      return;
    }
    const data = res?.ok ? ((await res.json()) as { contact: Partial<Contact> }) : null;
    if (!data) {
      toast.error(td('toastUpdateFailed'));
      return;
    }
    setContact((prev) => (prev ? { ...prev, ...data.contact } : prev));
    refreshAfterChange();
  }

  async function toggleTag(tagId: string) {
    if (!contact) return;
    setSavingTag(true);
    try {
      if (tagIds.includes(tagId)) {
        await deleteContactTag(contact.id, tagId);
        setTagIds((prev) => prev.filter((id) => id !== tagId));
      } else {
        await addContactTag(contact.id, tagId);
        setTagIds((prev) => [...prev, tagId]);
      }
      refreshAfterChange();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : td('toastUpdateFailed'));
    } finally {
      setSavingTag(false);
    }
  }

  async function addNote() {
    if (!contact || !newNote.trim()) return;
    setSavingNote(true);
    const { data: { session } } = await db.auth.getSession();
    if (!session?.user || !accountId) {
      toast.error(td('toastNotAuthenticated'));
      setSavingNote(false);
      return;
    }
    const { error } = await db.from('contact_notes').insert({
      contact_id: contact.id,
      account_id: accountId,
      user_id: session.user.id,
      note_text: newNote.trim(),
    });
    setSavingNote(false);
    if (error) {
      toast.error(td('toastNoteAddFailed'));
      return;
    }
    setNewNote('');
    toast.success(td('toastNoteAdded'));
    void loadNotes();
    refreshAfterChange();
  }

  async function deleteNote() {
    if (!noteToDelete) return;
    const { error } = await db.from('contact_notes').delete().eq('id', noteToDelete);
    setNoteToDelete(null);
    if (error) {
      toast.error(td('toastNoteDeleteFailed'));
      return;
    }
    setNotes((prev) => prev.filter((n) => n.id !== noteToDelete));
    toast.success(td('toastNoteDeleted'));
    refreshAfterChange();
  }

  /**
   * Message: open the contact's conversation when there is one; otherwise a
   * WhatsApp chat starts with an approved template, which needs a number, no
   * block and no opt-out (Instagram only lets the business reply).
   */
  const message = useCallback((data: ContactOverview | null = overview) => {
    if (!contact) return;
    const conversations = data?.conversations ?? [];
    const convo = [...conversations].sort((a, b) => (a.status !== 'closed' ? 0 : 1) - (b.status !== 'closed' ? 0 : 1))[0];
    if (convo) {
      router.push(conversationInboxPath(conversationChannelOf(convo), enabledChannels, convo.id));
      return;
    }
    const name = safeName(contact.name).split(' ')[0] || contactHandle(contact);
    if (contact.blocked_at) {
      toast.error(t('profile.message.blocked', { name }));
      return;
    }
    if (!contact.phone && !contact.wa_user_id) {
      setIgOnlyOpen(true);
      return;
    }
    if (contact.opted_out_at) {
      toast.error(t('profile.message.optedOut', { name }));
      return;
    }
    setPickerOpen(true);
  }, [contact, overview, router, enabledChannels, t]);

  // ?message=1 (the table's row menu): start the message flow once the contact has loaded.
  useEffect(() => {
    if (messageAsked.current || !contact || !overview || searchParams.get('message') !== '1') return;
    messageAsked.current = true;
    if (canMessage) message(overview);
  }, [contact, overview, searchParams, canMessage, message]);

  async function sendTemplate(template: MessageTemplate, sendValues: TemplateSendValues) {
    if (!contact) return;
    setSending(true);
    try {
      const res = await authFetch('/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // No conversation_id: the route finds or creates one for this contact.
          contact_id: contact.id,
          message_type: 'template',
          template_name: template.name,
          template_language: template.language,
          template_message_params: sendValues,
          template_params: sendValues.body,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        // It may have been sent: the server's text says so, without "not sent" around it.
        toast.error(payload?.code === 'send_uncertain' && payload.error ? payload.error : td('toastTemplateFailed', { reason: payload?.error || `HTTP ${res.status}` }));
        return;
      }
      toast.success(td('toastTemplateSent', { name: template.name }));
      if (channels?.composerTools) void reportTemplateUsed(template.id);
      // Jump to the chat the send opened (the reload also shows the send on the timeline).
      const fresh = await loadOverview();
      // The most recent WhatsApp chat: the one the send just wrote to.
      const convo = fresh?.conversations
        .filter((c) => c.channel === 'whatsapp')
        .reduce<(typeof fresh.conversations)[number] | null>((best, c) => (!best || (c.last_message_at ?? '') > (best.last_message_at ?? '') ? c : best), null);
      if (convo) router.push(conversationInboxPath('whatsapp', enabledChannels, convo.id));
    } catch (err) {
      toast.error(td('toastTemplateFailed', { reason: err instanceof Error ? err.message : td('networkError') }));
    } finally {
      setSending(false);
    }
  }

  async function handleDelete() {
    if (!contact) return;
    setDeleting(true);
    const { error } = await db.from('contacts').delete().eq('id', contact.id);
    setDeleting(false);
    if (error) {
      toast.error(tp('toastFailedDelete'));
      return;
    }
    toast.success(tp('toastDeleted'));
    onChanged?.();
    router.push('/contacts');
  }

  async function handleErase() {
    if (!contact) return;
    setDeleting(true);
    const res = await authFetch(`/api/contacts/${contact.id}/erase`, { method: 'POST' }).catch(() => null);
    setDeleting(false);
    if (!res?.ok) {
      toast.error(tp('toastEraseFailed'));
      return;
    }
    toast.success(tp('toastEraseQueued'));
    onChanged?.();
    router.push('/contacts');
  }

  async function copyHandle() {
    if (!contact) return;
    const handle = contact.phone || (overview?.instagram_usernames[0] ? `@${overview.instagram_usernames[0]}` : contactHandle(contact));
    try {
      await navigator.clipboard.writeText(handle);
      toast.success(t('profile.copied', { value: handle }));
    } catch {
      toast.error(t('profile.copyFailed'));
    }
  }

  async function exportContact() {
    if (!contact) return;
    const done = await downloadContactsCsv(`ids=${contact.id}`);
    if (!done.ok) toast.error(done.error || tp('segments.exportFailed'));
  }

  if (missing) {
    return (
      <EmptyState
        icon={UserRound}
        title={t('profile.notFoundTitle')}
        body={t('profile.notFoundText')}
        className="py-16"
        action={<Link href="/contacts" className={buttonVariants({ variant: 'outline' })}>{t('profile.backToPeople')}</Link>}
      />
    );
  }
  if (!contact) {
    return <PageLoading rows={6} />;
  }

  const displayName = safeName(contact.name) || contactHandle(contact)
    || (overview?.conversations.some((c) => c.channel === 'messenger') ? tl('facebookUser') : tp('unnamed'));
  const firstName = safeName(contact.name).split(' ')[0] || displayName;
  const lastSeen = overview?.conversations.reduce<string | null>((max, c) => (c.last_message_at && (!max || c.last_message_at > max) ? c.last_message_at : max), null) ?? null;
  const ownerOptionMissing = !!contact.owner_id && members.length > 0 && !members.some((m) => m.user_id === contact.owner_id);
  const contactTags = allTags.filter((tag) => tagIds.includes(tag.id));
  const timeline = overview?.timeline ?? [];
  const shownEvents = showAll ? timeline : timeline.slice(0, TIMELINE_PREVIEW);
  const hasWhatsApp = !!(contact.phone || contact.wa_user_id);
  const hasInstagram = overview?.has_instagram ?? false;

  const picture = (size: string) => (
    <span aria-hidden className={cn('flex shrink-0 items-center justify-center rounded-full font-semibold', size, avatarTone(contact.name || displayName))}>
      {initials(safeName(contact.name))}
    </span>
  );
  const pill = 'rounded-full px-2 py-0.5 text-[12px] font-medium';

  return (
    <div data-support-redact="" data-support-area="contacts.profile" className={cn('@container min-w-0 space-y-6', embedded && 'p-4 sm:p-5')} data-contact-embedded={embedded || undefined}>
      {/* Below 1024px the top bar has its own way back. */}
      {!embedded && <Link href="/contacts" className="inline-flex items-center max-lg:hidden gap-1.5 rounded-md text-[13px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
        <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden />
        {t('profile.backToPeople')}
      </Link>}

      {overview?.contact_archive && contact.archived_at && (
        <ArchivedBar date={formatDay(contact.archived_at, locale, timeZone)}
          by={contact.archived_by && members.length > 0 ? memberName(members, contact.archived_by) ?? (members.some((m) => m.user_id === contact.archived_by) ? t('owner.unnamedMember') : t('owner.formerMember')) : null}
          blocked={!!contact.blocked_at} onRestore={canEdit ? () => void setArchived(false) : undefined} />
      )}

      {/* Header: who this is and their labels, then what to do. Centred where it is narrow, like a contact card on a phone. */}
      <header className="flex flex-col items-center gap-4 text-center @2xl:flex-row @2xl:gap-5 @2xl:text-start" data-support-area="contacts.profile.header">
        {picture('size-20 text-[28px]')}
        <div className="w-full min-w-0 @2xl:w-auto @2xl:flex-1">
          <h1 className="text-[26px] leading-tight font-bold tracking-tight text-foreground [overflow-wrap:anywhere]"><Bdi>{displayName}</Bdi></h1>
          <p className="mt-1 text-[13px] text-muted-foreground">
            {[contact.city, t('profile.added', { date: formatDay(contact.created_at, locale, timeZone) }),
              lastSeen ? t('profile.lastSeen', { when: formatLastSeen(lastSeen, locale, timeZone, t) }) : null].filter(Boolean).join(' · ')}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5 @2xl:justify-start" role="group" aria-label={t('profile.labels')} data-support-area="contacts.profile.labels">
            {contact.opted_out_at && <span className={cn(pill, 'bg-amber-500/15 text-amber-700 dark:text-amber-300')}>{t('badges.optedOut')}</span>}
            {contact.blocked_at && <span data-testid="contact-blocked-badge" className={cn(pill, 'bg-destructive/10 text-destructive')}>{t('badges.blocked')}</span>}
            {contactTags.map((tag) => (
              <span key={tag.id} title={tagHint(tag)} className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-full bg-muted ps-2.5 pe-1 text-[13px] text-foreground has-[button]:pe-1 not-has-[button]:pe-2.5">
                <TagMark tag={tag} />
                <span className="truncate"><Bdi>{tag.name}</Bdi></span>
                {canEdit && (
                  <button type="button" disabled={savingTag} onClick={() => void toggleTag(tag.id)} aria-label={t('profile.removeLabel', { name: tag.name })}
                    className="flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
                    <X className="size-3" />
                  </button>
                )}
              </span>
            ))}
            {canEdit && (
              <DropdownMenu>
                <DropdownMenuTrigger render={<button type="button" className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-[13px] font-medium text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50" />}>
                  <Plus className="size-3.5" />
                  {t('profile.addLabel')}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="slim-scroll max-h-72 w-auto min-w-48 overflow-y-auto">
                  {allTags.length === 0 ? (
                    <p className="px-3 py-2 text-xs text-muted-foreground">{td('tagsTab.noTagsAvailable')}</p>
                  ) : allTags.map((tag) => (
                    <DropdownMenuCheckboxItem key={tag.id} checked={tagIds.includes(tag.id)} disabled={savingTag} onCheckedChange={() => void toggleTag(tag.id)}>
                      <TagMark tag={tag} />
                      {tag.name}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {!canEdit && contactTags.length === 0 && <p className="text-[13px] text-muted-foreground">{t('profile.noLabels')}</p>}
          </div>
        </div>
        <div className="flex items-center justify-center gap-2">
          {canMessage && (
            <Button onClick={() => message()} disabled={sending}>
              {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4 rtl:-scale-x-100" />}
              {t('profile.message.button')}
            </Button>
          )}
          {canEdit && (
            <Button variant="outline" onClick={() => setEditOpen(true)}>
              <Pencil className="size-4" />
              {tp('editAction')}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" size="icon" aria-label={t('profile.more')} />}>
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-52">
              <DropdownMenuItem onClick={() => void copyHandle()}>
                <Copy className="size-4" />
                {t('profile.copyHandle')}
              </DropdownMenuItem>
              {canExport && (
                <DropdownMenuItem onClick={() => void exportContact()}>
                  <Download className="size-4" />
                  {t('profile.exportOne')}
                </DropdownMenuItem>
              )}
              {canEdit && (
                <DropdownMenuItem onClick={() => void setBlocked(!contact.blocked_at)}>
                  <Ban className="size-4" />
                  {contact.blocked_at ? t('profile.unblock') : t('profile.block')}
                </DropdownMenuItem>
              )}
              {canEdit && (
                <>
                  <DropdownMenuSeparator />
                  {overview?.contact_archive && (
                    <DropdownMenuItem onClick={() => void setArchived(!contact.archived_at)}>
                      {contact.archived_at ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
                      {contact.archived_at ? tArchive('restore') : tArchive('archive')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem variant="destructive" onClick={() => setDeleteOpen(true)}>
                    <Trash2 className="size-4" />
                    {tp('deleteAction')}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      <div className={cn('grid grid-cols-1 items-start gap-x-5 gap-y-7', !embedded && '@4xl:grid-cols-[minmax(0,1fr)_360px]')}>
        <div className="flex min-w-0 flex-col gap-7">
          <AiSuggestionsCard key={contactId} contactId={contactId} refreshToken={changes}
            onUsed={() => { void loadContact(); void loadValues(); void loadOverview(); onChanged?.(); }} />
          <ProfileSection id="ct-details" title={t('profile.details')} area="contacts.profile.details">
            {DETAIL_KEYS.map((key) => (
              <FieldRow key={key} htmlFor={`ct-${key}`} label={t(`fields.${key}`)} error={fieldErrors[key]} errorId={`ct-${key}-error`}>
                <Input
                  id={`ct-${key}`}
                  type={key === 'email' ? 'email' : key === 'phone' ? 'tel' : 'text'}
                  value={draft[key]}
                  placeholder={t('profile.add')}
                  readOnly={!canEdit || (key === 'phone' && phoneMasked)}
                  title={key === 'phone' && phoneMasked ? td('phoneMaskedHint') : undefined}
                  aria-invalid={!!fieldErrors[key]}
                  aria-describedby={fieldErrors[key] ? `ct-${key}-error` : undefined}
                  onChange={(e) => setDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                  onBlur={() => void saveDetail(key)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    if (e.key === 'Escape') setDraft((prev) => ({ ...prev, [key]: contact[key] ?? '' }));
                  }}
                  className={ROW_CONTROL}
                />
              </FieldRow>
            ))}
            <FieldRow htmlFor="ct-owner" label={t('fields.owner')} error={fieldErrors.owner}>
              <OptionSelect
                id="ct-owner"
                value={contact.owner_id ?? ''}
                disabled={!canEdit}
                onValueChange={(v) => void saveOwner(v)}
                className={ROW_CONTROL}
                options={[
                  { value: '', label: t('owner.noOne') },
                  ...members.map((m) => ({ value: m.user_id, label: m.full_name || t('owner.unnamedMember') })),
                  ...(ownerOptionMissing ? [{ value: contact.owner_id!, label: t('owner.formerMember') }] : []),
                ]}
              />
            </FieldRow>
          </ProfileSection>

          <ProfileSection id="ct-custom" title={t('profile.customFields')} area="contacts.profile.custom-fields" action={
            <Link href="/contacts/fields" className="shrink-0 rounded-md text-[13px] font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
              {t('profile.manageFields')}
            </Link>
          }>
            {customFields.length === 0 ? <EmptyLine>{t('profile.noCustomFields')}</EmptyLine> : customFields.map((f) => (
              <FieldRow key={f.id} htmlFor={`cf-${f.id}`} label={f.field_name} error={valueErrors[f.id]}>
                <CustomFieldInput
                  id={`cf-${f.id}`}
                  type={f.field_type}
                  choices={f.choices}
                  value={values[f.id] ?? ''}
                  disabled={!canEdit}
                  onChange={(v) => setValues((prev) => ({ ...prev, [f.id]: v }))}
                  onCommit={(v) => void saveValue(f.id, v)}
                  className={ROW_CONTROL}
                />
              </FieldRow>
            ))}
          </ProfileSection>

          <ProfileSection id="ct-notes" title={t('profile.notes')} hint={t('profile.notesHint')} area="contacts.profile.notes">
            {canEdit && (
              <div className="flex flex-col items-end gap-2 px-4 py-3">
                <Textarea
                  value={newNote}
                  rows={2}
                  aria-label={t('profile.newNote')}
                  placeholder={t('profile.notePlaceholder', { name: firstName })}
                  onChange={(e) => setNewNote(e.target.value)}
                  className={cn(groupedControl, '-mx-2 min-h-[44px] w-[calc(100%+1rem)] resize-none rounded-[8px] px-2 py-1.5 text-[15px] md:text-[15px]')}
                />
                <Button size="sm" onClick={() => void addNote()} disabled={!newNote.trim() || savingNote}>
                  {savingNote ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                  {t('profile.addNote')}
                </Button>
              </div>
            )}
            {notes.map((note) => (
              <div key={note.id} className={cn(ROW_HAIRLINE, 'flex items-start gap-3 px-4 py-3')}>
                <div className="min-w-0 flex-1">
                  <p className="text-[15px] leading-snug whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{note.note_text}</p>
                  <small className="mt-1 block text-xs text-muted-foreground">
                    {[memberName(members, note.user_id), formatWhen(note.created_at, locale, timeZone, t)].filter(Boolean).join(' · ')}
                  </small>
                </div>
                {canEdit && (
                  <Button variant="ghost" size="icon-sm" className="-me-2 text-muted-foreground hover:text-destructive" aria-label={td('deleteNote')} onClick={() => setNoteToDelete(note.id)}>
                    <Trash2 className="size-3.5" />
                  </Button>
                )}
              </div>
            ))}
          </ProfileSection>

          <ProfileSection id="ct-timeline" title={t('profile.timeline')} area="contacts.profile.timeline">
            {timeline.length === 0 ? <EmptyLine>{overview ? t('profile.noEvents') : t('loading')}</EmptyLine> : (
              <ul className="px-4 py-3.5">
                {shownEvents.map((event, i) => (
                  <ActivityRow key={`${event.kind}-${event.at}-${i}`} icon={<EventIcon kind={event.kind} />} text={describeEvent(event)} when={formatWhen(event.at, locale, timeZone, t)} />
                ))}
              </ul>
            )}
            {timeline.length > TIMELINE_PREVIEW && (
              <MoreRow onClick={() => setShowAll((v) => !v)}>{showAll ? t('profile.showLess') : t('profile.showAll', { count: timeline.length })}</MoreRow>
            )}
          </ProfileSection>
          <ContactTimeline contactId={contactId} />
        </div>

        <aside className="flex min-w-0 flex-col gap-7" data-support-area="contacts.profile.sidebar">
          {/* Messaging consent, one switch per channel */}
          <ProfileSection id="ct-messaging" title={t('profile.messaging')} area="contacts.profile.messaging">
            <div className={cn(ROW_HAIRLINE, 'flex min-h-14 items-center gap-3 px-4 py-2.5')}>
              <ChannelGlyph channel="whatsapp" className="size-7" />
              <div className="min-w-0 flex-1">
                <strong className="block text-[15px] font-normal text-foreground">WhatsApp</strong>
                <small className="block text-xs text-muted-foreground">
                  {!hasWhatsApp ? t('profile.consent.notConnected')
                    : contact.opted_out_at ? t('profile.consent.optedOut')
                      : contact.opted_in_at ? t('profile.consent.optedInOn', { date: formatDay(contact.opted_in_at, locale, timeZone) })
                        : t('profile.consent.noRecord')}
                </small>
              </div>
              <Switch
                checked={hasWhatsApp && !contact.opted_out_at}
                disabled={!hasWhatsApp || !canEdit || savingConsent !== null}
                aria-label={t('profile.consent.whatsappLabel')}
                onCheckedChange={(on) => (on ? setOptInAsk(true) : void setConsent('whatsapp', 'opted_out'))}
              />
            </div>
            <div className={cn(ROW_HAIRLINE, 'flex min-h-14 items-center gap-3 px-4 py-2.5 before:start-14!')}>
              <ChannelGlyph channel="instagram" className="size-7" />
              <div className="min-w-0 flex-1">
                <strong className="block text-[15px] font-normal text-foreground">Instagram</strong>
                <small className="block text-xs text-muted-foreground">
                  {!hasInstagram ? t('profile.consent.notConnected')
                    : contact.instagram_opted_out_at ? t('profile.consent.optedOut') : t('profile.consent.subscribed')}
                </small>
              </div>
              <Switch
                checked={hasInstagram && !contact.instagram_opted_out_at}
                disabled={!hasInstagram || !canEdit || savingConsent !== null}
                aria-label={t('profile.consent.instagramLabel')}
                onCheckedChange={(on) => void setConsent('instagram', on ? 'opted_in' : 'opted_out')}
              />
            </div>
            {smsCampaignsUiEnabled() && (
              <div className={cn(ROW_HAIRLINE, 'flex min-h-14 items-center gap-3 px-4 py-2.5 before:start-14!')}>
                <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"><MessageSquareText className="size-4" /></span>
                <div className="min-w-0 flex-1">
                  <strong className="block text-[15px] font-normal text-foreground">{t('profile.consent.smsName')}</strong>
                  <small className="block text-xs text-muted-foreground">
                    {contact.sms_opted_out_at ? t('profile.consent.smsOptedOutOn', { date: formatDay(contact.sms_opted_out_at, locale, timeZone), days: SMS_OPT_OUT_LOCK_DAYS })
                      : contact.sms_opted_in_at ? t('profile.consent.optedInOn', { date: formatDay(contact.sms_opted_in_at, locale, timeZone) })
                        : t('profile.consent.smsUnknown')}
                  </small>
                  {!contact.sms_opted_in_at && !contact.sms_opted_out_at && canEdit && (
                    <Button variant="link" size="sm" className="h-auto min-h-6 p-0 text-xs" disabled={savingConsent !== null} onClick={() => setSmsAsk('opted_out')}>
                      {t('profile.consent.smsRefused')}
                    </Button>
                  )}
                </div>
                <Switch
                  checked={!!contact.sms_opted_in_at && !contact.sms_opted_out_at}
                  disabled={!canEdit || savingConsent !== null}
                  aria-label={t('profile.consent.smsName')}
                  onCheckedChange={(on) => setSmsAsk(on ? 'opted_in' : 'opted_out')}
                />
              </div>
            )}
            <div className="border-t border-separator px-4 pb-1.5 empty:hidden">
              <ConsentHistory key={[contact.id, contact.opted_out_at, contact.opted_in_at, contact.instagram_opted_out_at, contact.messenger_opted_out_at, contact.messenger_opted_in_at, contact.sms_opted_out_at, contact.sms_opted_in_at].join(':')} contactId={contact.id} />
            </div>
            <div className="space-y-3 px-4 pb-3 empty:hidden">
              <ContactIdentities contactId={contact.id} onChanged={refreshAfterChange} />
              <InstagramFacts contactId={contact.id} className="border-t border-separator pt-3" />
            </div>
          </ProfileSection>

          {showActivity && (
            <ProfileSection id="ct-activity-stats" title={<ActivityTitle stats={summary?.activity} />} area="contacts.profile.activity-stats" action={summary?.activity ? <ActivityPill stats={summary.activity} /> : null}>
              {summary === undefined ? <EmptyLine>{t('loading')}</EmptyLine> : <div className="px-4 pt-3 pb-1"><ActivityStatsBlock stats={summary?.activity ?? null} /></div>}
            </ProfileSection>
          )}

          <ProfileSection id="ct-convos" title={t('profile.conversations')} area="contacts.profile.conversations">
            {overview && overview.conversations.length > 0 ? overview.conversations.map((c) => (
              <GroupedListRow
                key={c.id}
                href={conversationInboxPath(conversationChannelOf(c), enabledChannels, c.id)}
                leading={<ChannelGlyph channel={conversationChannelOf(c)} className="size-7" />}
                title={c.last_message_text === DELETED_PREVIEW ? tl('deletedMessage') : c.last_message_text === HIDDEN_PREVIEW ? tl('hiddenMessage') : c.last_message_text || chatName(c.channel, tChannel('webchat'))}
                subtitle={
                  <span className="flex min-w-0 items-center gap-1.5 text-xs">
                    <span className="shrink-0">
                      {[chatName(c.channel, tChannel('webchat')), c.last_message_at ? formatLastSeen(c.last_message_at, locale, timeZone, t) : null].filter(Boolean).join(' · ')}
                    </span>
                    {c.channel === 'instagram'
                      ? <ConversationAccountBadge conversation={c} accounts={igAccounts} className="min-w-0" />
                      : c.channel !== 'messenger' && <ConversationNumberBadge conversation={c} numbers={whatsappNumbers} className="min-w-0" />}
                  </span>
                }
                trailing={
                  <span className={cn(pill, c.status === 'closed' ? 'bg-muted text-muted-foreground' : 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300')}>
                    {c.status === 'closed' ? t('profile.closed') : t('profile.open')}
                  </span>
                }
              />
            )) : (
              <EmptyLine action={canMessage ? (
                <Button variant="outline" size="sm" onClick={() => message()}>
                  <MessageSquare className="size-3.5" />
                  {t('profile.startConversation')}
                </Button>
              ) : null}>{t('profile.noConversations')}</EmptyLine>
            )}
          </ProfileSection>

          <ProfileSection id="ct-orders" title={t('profile.orders')} area="contacts.profile.orders">
            {showShopStats && <div className="border-b border-separator px-4 pt-3 pb-1 empty:hidden"><ShopStatsBlock stats={summary?.shop_stats} /></div>}
            {overview && overview.orders.length > 0 ? overview.orders.map((o) => (
              <GroupedListRow key={o.id} href={`/commerce/orders/${o.id}`} title={t('profile.orderName', { ref: orderRef(o) })}
                subtitle={`${formatDay(o.created_at, locale, timeZone)}${isOrderStatus(o.status) ? ` · ${tOrder(o.status)}` : ''}`}
                trailing={<span className="tabular-nums text-foreground">{formatMoney(o.total_minor, o.currency, { locale })}</span>} />
            )) : <EmptyLine>{t('profile.noOrders')}</EmptyLine>}
          </ProfileSection>

          {/* Payments (agents and above, like orders) */}
          {canShop && <ContactPayments contactId={contactId} />}
          {canShop && overview?.contact_addresses && <ContactAddresses contactId={contact.id} name={contact.name} phone={contact.phone} />}

          <AreaScope area="appointments"><ContactAppointmentsCard contactId={contact.id} contactName={contact.name} /></AreaScope>

          {/* v2.1-h: the linked CRM record; renders nothing unless a CRM is switched on and connected. */}
          <CrmSection key={contact.id} contactId={contact.id} variant="card" titleClassName="text-headline px-4 text-foreground" cardClassName={cn(GROUP_SURFACE, 'p-4')} />

          {isOpen('/pipelines') && <ProfileSection id="ct-deals" title={t('profile.deals')} area="contacts.profile.deals">
            {deals.length > 0 ? deals.map((deal) => (
              <GroupedListRow key={deal.id} href={`/pipelines?deal=${encodeURIComponent(deal.id)}`} title={deal.title}
                subtitle={[deal.stage?.name, deal.status && deal.status !== 'open' ? deal.status : null].filter(Boolean).join(' · ')}
                trailing={<span className="tabular-nums text-foreground">{formatCurrency(deal.value ?? 0, deal.currency || defaultCurrency)}</span>} />
            )) : <EmptyLine>{td('dealsTab.noDeals')}</EmptyLine>}
          </ProfileSection>}
        </aside>
      </div>

      <ContactForm
        open={editOpen}
        onOpenChange={setEditOpen}
        contact={contact}
        contactTags={tagIds.map((tagId) => ({ id: tagId, contact_id: contact.id, tag_id: tagId }))}
        onSaved={() => {
          void loadContact();
          void loadTags();
          refreshAfterChange();
        }}
      />

      <TemplatePicker open={pickerOpen} onOpenChange={setPickerOpen} onSelect={(tpl, v) => void sendTemplate(tpl, v)} />

      {/* Instagram only lets a business reply */}
      <AskWindow open={igOnlyOpen} onOpenChange={setIgOnlyOpen} picture={<ChannelGlyph channel="instagram" className="size-12 [&_svg]:size-6" />}
        title={t('profile.message.igOnlyTitle')} text={t('profile.message.igOnlyText', { name: firstName })}>
        <Button onClick={() => setIgOnlyOpen(false)}>{t('profile.ok')}</Button>
      </AskWindow>

      {/* Turning WhatsApp messages on: record an opt-in, or only remove the opt-out */}
      <AskWindow open={optInAsk} onOpenChange={setOptInAsk} picture={<ChannelGlyph channel="whatsapp" className="size-12 [&_svg]:size-6" />}
        title={t('profile.consent.askTitle', { name: firstName })} text={t('profile.consent.askText')}>
        <Button onClick={() => { setOptInAsk(false); void setConsent('whatsapp', 'opted_in'); }}>{t('profile.consent.yesAgreed')}</Button>
        {contact.opted_out_at && (
          <Button variant="outline" onClick={() => { setOptInAsk(false); void setConsent('whatsapp', 'cleared'); }}>{t('profile.consent.onlyClear')}</Button>
        )}
        <Button variant="outline" onClick={() => setOptInAsk(false)} data-ask-cancel>{t('cancel')}</Button>
      </AskWindow>

      {/* SMS consent: a yes needs the person's word, and a no holds for 90 days */}
      <AskWindow open={smsAsk !== null} onOpenChange={(open) => { if (!open) setSmsAsk(null); }} picture={<MessageSquareText aria-hidden className="size-10 text-muted-foreground" />}
        title={t(smsAsk === 'opted_out' ? 'profile.consent.smsStopTitle' : 'profile.consent.smsAskTitle', { name: firstName })}
        text={smsAsk === 'opted_out' ? t('profile.consent.smsStopText', { days: SMS_OPT_OUT_LOCK_DAYS }) : t('profile.consent.smsAskText')}>
        <Button onClick={() => { const state = smsAsk; setSmsAsk(null); if (state) void setConsent('sms', state); }}>
          {t(smsAsk === 'opted_out' ? 'profile.consent.smsStopYes' : 'profile.consent.yesAgreed')}
        </Button>
        <Button variant="outline" onClick={() => setSmsAsk(null)} data-ask-cancel>{t('cancel')}</Button>
      </AskWindow>

      {/* Delete, or (admins) erase everything stored about the person */}
      <AskWindow open={deleteOpen} onOpenChange={setDeleteOpen} picture={picture('size-12 text-[17px]')}
        title={tp('deleteContactTitle')} text={tp('deleteContactDesc', { name: displayName })} note={canEditSettings ? tp('eraseHint') : undefined}>
        <Button variant="destructive" onClick={() => void handleDelete()} disabled={deleting}>
          {deleting && <Loader2 className="size-4 animate-spin" />}
          {tp('deleteBtn')}
        </Button>
        {canEditSettings && (
          <Button variant="outline" onClick={() => void handleErase()} disabled={deleting} className="text-destructive hover:text-destructive">{tp('eraseBtn')}</Button>
        )}
        <Button variant="outline" onClick={() => setDeleteOpen(false)} data-ask-cancel>{tp('cancel')}</Button>
      </AskWindow>

      <AskWindow open={noteToDelete !== null} onOpenChange={(open) => !open && setNoteToDelete(null)}
        picture={<span className="flex size-12 items-center justify-center rounded-full bg-destructive/10 text-destructive"><Trash2 className="size-5" /></span>}
        title={t('profile.deleteNoteTitle')} text={t('profile.deleteNoteText')}>
        <Button variant="destructive" onClick={() => void deleteNote()}>{tp('deleteBtn')}</Button>
        <Button variant="outline" onClick={() => setNoteToDelete(null)} data-ask-cancel>{t('cancel')}</Button>
      </AskWindow>
    </div>
  );

  /** One timeline row in words (ids resolved to member, label and field names). */
  function describeEvent(event: TimelineEvent): string {
    const d = event.detail as Record<string, unknown>;
    const who = memberName(members, event.actor_id);
    const by = (text: string) => (who ? t('timeline.by', { text, name: who }) : text);
    // v3.4-b: the AI filled it, or a member took over what the AI heard.
    const byAi = (field: string) => (d.by !== 'ai' ? null : event.actor_id ? by(t('timeline.aiUsed', { field })) : t('timeline.aiFilled', { field }));
    switch (event.kind) {
      case 'created':
        return t('timeline.created');
      case 'conversation_started':
        return t('timeline.conversation', { channel: chatName(d.channel, tChannel('webchat')) });
      case 'order_placed':
        return t('timeline.order');
      case 'tag_added':
        return t('timeline.tagAdded', { name: String(d.tag_name ?? '') });
      case 'tag_removed':
        if (d.by === 'ai') return d.tag_name ? t('timeline.aiTagRemoved', { name: String(d.tag_name) }) : t('timeline.aiTagRemovedDeleted');
        return by(d.tag_name ? t('timeline.tagRemoved', { name: String(d.tag_name) }) : t('timeline.tagRemovedDeleted'));
      case 'note_added':
        return by(t('timeline.note'));
      case 'field_changed': {
        const field = DETAIL_KEYS.includes(d.field as DetailKey) ? t(`fields.${d.field as DetailKey}`) : String(d.field ?? '');
        return byAi(field) ?? by(t('timeline.fieldChanged', { field }));
      }
      case 'custom_field_changed': {
        const name = customFields.find((f) => f.id === d.field_id)?.field_name ?? t('timeline.deletedField');
        return byAi(name) ?? by(d.cleared ? t('timeline.customCleared', { field: name }) : t('timeline.customSet', { field: name }));
      }
      case 'owner_changed': {
        const owner = memberName(members, typeof d.owner_id === 'string' ? d.owner_id : null);
        return by(d.owner_id ? t('timeline.assigned', { name: owner ?? t('owner.formerMember') }) : t('timeline.ownerRemoved'));
      }
      case 'consent_changed': {
        const channel = d.channel === 'instagram' ? 'Instagram' : d.channel === 'sms' ? 'SMS' : 'WhatsApp';
        const key = d.state === 'opted_out' ? 'timeline.optedOut' : d.state === 'cleared' ? 'timeline.optOutCleared' : 'timeline.optedIn';
        return by(t(key, { channel }));
      }
      case 'blocked':
        return by(t('timeline.blocked'));
      case 'unblocked':
        return by(t('timeline.unblocked'));
      case 'booking':
        return by(t(`timeline.booking.${bookingTimelineEvent(d)}`, { service: String(d.service_name ?? '') }));
      case 'template_sent':
        return by(typeof d.template === 'string' && d.template ? t('timeline.templateSentNamed', { name: d.template }) : t('timeline.templateSent'));
      case 'deal_stage_moved':
        return aiMoveText(tMoves, d.from_stage, d.to_stage);
      default:
        return '';
    }
  }
}

function EventIcon({ kind }: { kind: TimelineEvent['kind'] }) {
  const cls = 'size-3.5';
  switch (kind) {
    case 'conversation_started': return <Inbox className={cls} />;
    case 'order_placed': return <ShoppingBag className={cls} />;
    case 'tag_added':
    case 'tag_removed': return <TagIcon className={cls} />;
    case 'note_added': return <FileText className={cls} />;
    case 'owner_changed': return <UserRound className={cls} />;
    case 'consent_changed': return <Check className={cls} />;
    case 'blocked':
    case 'unblocked': return <Ban className={cls} />;
    case 'template_sent': return <Send className={`${cls} rtl:-scale-x-100`} />;
    case 'booking': return <CalendarDays className={cls} />;
    case 'created': return <Upload className={cls} />;
    case 'deal_stage_moved': return <GitBranch className={cls} />;
    case 'field_changed':
    case 'custom_field_changed': return <Pencil className={cls} />;
    default: return <CircleDot className={cls} />;
  }
}
