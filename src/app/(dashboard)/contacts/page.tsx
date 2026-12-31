'use client';

// Contacts > All contacts, laid out like the Inbox: one toolbar bar (search, filters, view, add), the
// contact list on the left and the open contact beside it. Search, filters (segment, list,
// tags, owner, channel, consent), sorting, bulk actions and 25-per-page
// pagination. Every row lists through GET /api/contacts/bulk/view, so the
// count shown is the count a bulk action on "every matching contact" checks.
// From xl a row opens the profile in the panel (?c=<id>); below that it opens /contacts/[id].

import { Suspense, useState, useEffect, useCallback, useContext, useRef, useSyncExternalStore } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { createClient } from '@/lib/data/client';
import { toast } from 'sonner';
import type { Contact, Tag, ContactTag } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Checkbox } from '@/components/ui/checkbox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Archive,
  ArchiveRestore,
  ListPlus,
  Search,
  Plus,
  Upload,
  MoreHorizontal,
  Pencil,
  Trash2,
  Loader2,
  Users,
  SlidersHorizontal,
  ShieldCheck,
  AtSign,
  Download,
  List,
  X,
  Tag as TagIcon,
  PauseCircle,
  BellOff,
  ArrowUpDown,
  Table2,
  ArrowUp,
  ArrowDown,
  UserRound,
  Flame,
  UserPlus,
  UsersRound,
} from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { safeName } from '@/lib/ui/bidi';
import { changeListMembers, fetchLists, fetchSegmentList, pickableLists, type ListSummary, type SegmentSummary } from '@/lib/audience/client';
import { groupTagsByCategory } from '@/lib/contacts/tag-groups';
import { TagMark } from '@/components/contacts/tag-mark';
import { Label } from '@/components/ui/label';
import { planAllows, usePlan } from '@/lib/billing/client';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { TablePagination } from '@/components/ui/table-pagination';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { MessageMenuItem } from '@/components/contacts/message-menu-item';
import { SegmentBuilderDialog } from '@/components/contacts/segment-builder-dialog';
import { ContactForm } from '@/components/contacts/contact-form';
import { ImportModal } from '@/components/contacts/import-modal';
import { NewListDialog } from '@/components/contacts/new-list-dialog';
import { filtersAsSegmentConditions } from '@/components/contacts/filter-segment';
import { LeadScoreCell, TEMPERATURE_STYLE, useLeadScores } from '@/components/contacts/lead-score-cell';
import { LEAD_BOUNDS, LEAD_TEMPERATURES, type LeadTemperature } from '@/lib/ai/assess/temperature';
import { ContactsHeader } from '@/components/contacts/contacts-header';
import { ConfirmDialog, useConfirm } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { EmptyState } from '@/components/ui/empty-state';
import { PageLoading } from '@/components/ui/page-loading';
import { CustomFieldInput } from '@/components/contacts/custom-field-input';
import { OptionSelect } from '@/components/ui/option-select';
import { downloadContactsCsv, useContactMembers, useCustomFields } from '@/components/contacts/contacts-client';
import { ContactProfile } from '@/components/contacts/contact-profile';
import { ShopStatsSwitch } from '@/components/contacts/contact-shop-stats';
import { CONTACT_COLUMNS, CONTACT_SORT_KEYS, toggleContactColumn, useContactArchive, useContactBulkSequence, useContactColumns, useContactOrder, useContactsLayout, useContactTools, type ContactColumn, type ContactsLayout } from '@/components/contacts/contact-columns';
import { useArchiveContact } from '@/components/contacts/archive-contact';
import { BulkSequenceDialog, type BulkSequenceRequest } from '@/components/contacts/bulk-sequence-dialog';
import { ContactViewNotes, ContactViewsMenu, type OpenContactView } from '@/components/contacts/contact-views-menu';
import { contactInitials, contactLabel, formatDay, formatLastSeen } from '@/components/contacts/format';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useFeature } from '@/hooks/use-feature';
import { InboxFilterPicker, type FilterCategory } from '@/components/inbox/inbox-filter-picker';
import type { AudienceCondition } from '@/lib/audience/filter';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { GatedButton } from '@/components/ui/gated-button';
import { useLocale, useTranslations } from 'next-intl';
import { PAUSE_MINUTES_CHOICES } from '@/lib/flows/types';
import type { ContactSort } from '@/lib/contacts/bulk';
import type { ContactView, ContactViewDto } from '@/lib/contacts/views';

const PAGE_SIZE = 25;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A filter rendered as a soft chip (a menu or a popover trigger). */
const CHIP =
  'h-8 max-w-56 shrink-0 cursor-pointer truncate rounded-full border border-border bg-card px-3 text-[13px] text-muted-foreground transition-colors duration-150 hover:bg-muted focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50';

/** One filter in use, shown under the bar with a way to remove it (and, for a segment or list, a link to its page). */
function FilterChip({ label, onRemove, removeLabel, removeAria, href, hrefLabel, dot }: {
  label: string;
  onRemove: () => void;
  removeLabel: string;
  removeAria?: string;
  href?: string;
  hrefLabel?: string;
  dot?: string;
}) {
  return (
    <span className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-full bg-primary/10 ps-3 pe-1 text-[13px] font-semibold text-primary">
      {dot && <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: dot }} aria-hidden />}
      {href ? (
        <Link href={href} title={hrefLabel} className="min-w-0 truncate rounded-sm underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-primary">
          {label}
          {hrefLabel && <span className="sr-only">, {hrefLabel}</span>}
        </Link>
      ) : (
        <span className="min-w-0 truncate">{label}</span>
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label={removeAria ?? `${removeLabel}: ${label}`}
        className="flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-primary/15 focus-visible:outline-2 focus-visible:outline-primary"
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}

/** A row of the table: the contact, its tags and the columns the list endpoint adds. */
interface ContactRow extends Contact {
  tags?: Tag[];
  owner_name?: string | null;
  last_seen_at?: string | null;
  instagram_username?: string | null;
  /** v2.3-f: they write on Messenger; without a name they are a "Facebook user". */
  on_messenger?: boolean;
}

/** Stage 5: the contacts page's channel filter ('' is every contact). */
type ChannelView = '' | 'whatsapp' | 'instagram';
type InstagramStatus = 'subscribed' | 'unsubscribed' | 'none';
type OwnerFilter = '' | 'none' | string;
type ConsentFilter = '' | 'opted_in' | 'opted_out';

/** The Stage 5 bulk actions (POST /api/contacts/bulk, src/lib/contacts/bulk.ts). */
type Stage5BulkAction =
  | { type: 'remove_tag'; tagId: string }
  | { type: 'unsubscribe_instagram' }
  | { type: 'pause_automations'; minutes: number | null }
  | { type: 'set_field'; fieldId: string; value: string }
  | { type: 'assign_owner'; ownerId: string | null }
  | { type: 'archive' | 'restore' };

const TH = 'h-11 text-xs font-medium text-muted-foreground';
const defaultDir = (sort: ContactSort): 'asc' | 'desc' => (sort === 'created' || sort === 'seen' ? 'desc' : 'asc');

/** The round tick of the list. Its ring is darker than a field's edge, so an empty one still shows in dark mode. */
const ROUND_TICK = 'size-[18px] rounded-full border-[1.5px]! border-muted-foreground/60! data-[checked]:border-primary! data-[indeterminate]:border-primary!';

export default function ContactsPage() {
  return (
    <Suspense fallback={null}>
      <ContactsPeople />
    </Suspense>
  );
}

/** True from xl (1280px), where the open contact shows beside the list. */
function subscribeWide(notify: () => void) {
  const query = window.matchMedia('(min-width: 1280px)');
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
}
function useIsWide() {
  return useSyncExternalStore(subscribeWide, () => window.matchMedia('(min-width: 1280px)').matches, () => false);
}

function ContactsPeople() {
  const t = useTranslations('Contacts.page');
  const tr = useTranslations('Contacts.redesign');
  const tv = useTranslations('Contacts.views');
  const tGate = useTranslations('GatedButton');
  const tDup = useTranslations('Contacts.duplicates');
  const tTags = useTranslations('Settings.tagsAndFields.manage');
  const router = useRouter();
  const searchParams = useSearchParams();
  const isWide = useIsWide();
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const contactTools = useContactTools();
  // A07 (152, 172): the server's switches. Off, the page has no button for either.
  const archiveOn = useContactArchive();
  const bulkSequenceOn = useContactBulkSequence();
  const tArchive = useTranslations('Contacts.archive');
  const tSequence = useTranslations('Contacts.bulkSequence');
  const archiveContact = useArchiveContact();
  // A07 (176): the open saved view. Its columns and layout stand in for the member's usual ones, which stay as they are.
  const [openView, setOpenView] = useState<OpenContactView | null>(null);
  const [usualLayout, setUsualLayout] = useContactsLayout();
  const [usualColumns, saveUsualColumn] = useContactColumns();
  const layout = openView?.layout ?? usualLayout;
  const visibleColumns = openView?.columns ?? usualColumns;
  const setLayout = (next: ContactsLayout) => (openView ? setOpenView({ ...openView, layout: next }) : setUsualLayout(next));
  const setVisibleColumns = async (column: ContactColumn, on: boolean) => {
    if (!openView) return saveUsualColumn(column, on);
    setOpenView({ ...openView, columns: new Set(toggleContactColumn(openView.columns, column, on)) });
    return true;
  };
  const tableMode = layout === 'table';
  const db = createClient();
  const canEdit = useCan('send-messages');
  const canEditSettings = useCan('edit-settings');
  const canUseSequences = useCan('send-messages', 'automation');
  const canExport = planAllows(usePlan(), 'contact_export');
  // Taken away from a custom role: no export button at all, and no upgrade hint for it.
  const showsExport = useFeature('contacts.export') && canEditSettings;
  const members = useContactMembers();
  const { fields: customFields } = useCustomFields();

  const shopStats = useContext(ShopStatsSwitch);
  const [contacts, setContacts] = useState<ContactRow[]>([]);
  // Advisory AI lead scores for the contacts on screen (agents and above).
  const { scores: leadScores, allowed: canUseLeads } = useLeadScores(contacts.map((c) => c.id));
  const [loading, setLoading] = useState(true);
  // The last load failed: the table shows what happened and Retry, never the old rows.
  const [loadError, setLoadError] = useState(false);
  const [search, setSearch] = useState('');
  // The term the rows were fetched for: follows the box 300 ms after typing stops, so a word is
  // one request, not one per key. Stale responses are dropped by fetchSeq below.
  const [searchTerm, setSearchTerm] = useState('');
  useEffect(() => {
    const id = setTimeout(() => setSearchTerm(search.trim()), 300);
    return () => clearTimeout(id);
  }, [search]);
  const [page, setPage] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  // Tag filter — contacts shown must have ANY of these tags (OR).
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  // Saved segment view; replaces the tag filter while active. ?segment= comes from the Segments tab.
  const [segments, setSegments] = useState<SegmentSummary[]>([]);
  const [segmentId, setSegmentId] = useState(() => {
    const id = searchParams.get('segment') ?? '';
    return UUID.test(id) ? id : '';
  });
  const [builderOpen, setBuilderOpen] = useState(false);
  // v1.4-i: the builder offers the best-customer groups.
  const [rfmReady, setRfmReady] = useState(false);
  // v3.1-b: the builder offers the campaign-button and form-answer conditions.
  const [audienceTools, setAudienceTools] = useState(false);
  const [editingSegment, setEditingSegment] = useState<SegmentSummary | null>(null);
  // "Save as segment": the filters in use as the new segment's conditions.
  const [segmentPrefill, setSegmentPrefill] = useState<AudienceCondition[] | null>(null);
  // Static list view; like a segment, it replaces the tag filter. ?list= comes from the Lists tab.
  const [lists, setLists] = useState<ListSummary[]>([]);
  const [listId, setListId] = useState(() => {
    // A segment link wins: the two views never apply together.
    const id = searchParams.get('list') ?? '';
    return UUID.test(id) && !UUID.test(searchParams.get('segment') ?? '') ? id : '';
  });
  const [newListOpen, setNewListOpen] = useState(false);
  const [listBusy, setListBusy] = useState(false);
  const [campaigns, setCampaigns] = useState<{ id: string; name: string; channel?: string }[]>([]);
  const [exporting, setExporting] = useState(false);
  // Contacts redesign: owner and consent filters, and the table's sort.
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>('');
  const [consentFilter, setConsentFilter] = useState<ConsentFilter>('');
  const [leadFilter, setLeadFilter] = useState<'' | LeadTemperature>('');
  // A07 (152): the archived contacts instead of the others. Not part of a saved view.
  const [archivedView, setArchivedView] = useState(false);
  const tAssess = useTranslations('AiAssessment');
  const { sort, ready: sortReady, pick: pickSort, show: showSort } = useContactOrder();

  // Modals
  const [formOpen, setFormOpen] = useState(false);
  const [editContact, setEditContact] = useState<Contact | null>(null);
  const [editContactTags, setEditContactTags] = useState<ContactTag[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Contact | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Bulk selection: rows ticked on this page, or (allMatching) every
  // contact matching the current view, acted on server-side by filter.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // "Select" in the list: every row shows its tick, and a click ticks the row instead of opening it.
  const [selectMode, setSelectMode] = useState(false);
  const selecting = selectMode || selected.size > 0;
  const [allMatching, setAllMatching] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkSequence, setBulkSequence] = useState<BulkSequenceRequest | null>(null);
  const listRef = useRef<HTMLElement>(null);

  // Stage 5: channel filter, "subscribed only" and the Instagram status, offered
  // only while Instagram is on (a WhatsApp-only workspace sees the page it had).
  const tc = useTranslations('Contacts.filters');
  const tcs = useTranslations('Contacts.channelStatus');
  const tb = useTranslations('Contacts.bulk');
  const confirm = useConfirm();
  const tPause = useTranslations('Inbox.pause');
  const tList = useTranslations('Inbox.conversationList');
  const { data: channels } = useWorkspaceChannels();
  const instagramOn = channels?.enabled.includes('instagram') ?? false;
  const [channelView, setChannelView] = useState<ChannelView>('');
  const [subscribedOnly, setSubscribedOnly] = useState(false);
  const [igStatus, setIgStatus] = useState<Record<string, InstagramStatus>>({});
  const [setFieldOpen, setSetFieldOpen] = useState(false);
  const [bulkFieldId, setBulkFieldId] = useState('');
  const [bulkFieldValue, setBulkFieldValue] = useState('');

  // All tags for display
  const [tagsMap, setTagsMap] = useState<Record<string, Tag>>({});

  // Guards against out-of-order fetch responses: each fetchContacts run
  // claims a sequence number and only the latest is allowed to commit its
  // results, so a slower earlier request can never render stale rows.
  const fetchSeq = useRef(0);

  // "View contact" from the inbox links here with ?contact=<id>: open that contact's page.
  useEffect(() => {
    const id = searchParams.get('contact');
    if (id && UUID.test(id)) router.replace(`/contacts/${id}`);
  }, [searchParams, router]);

  const fetchTags = useCallback(async () => {
    const { data } = await db.from('tags').select('*');
    if (data) {
      const map: Record<string, Tag> = {};
      data.forEach((t) => (map[t.id] = t));
      setTagsMap(map);
      // Drop any filter selections whose tag no longer exists (e.g. a tag
      // deleted elsewhere) so it can't linger invisibly in the query.
      setSelectedTagIds((prev) => {
        const pruned = prev.filter((id) => map[id]);
        return pruned.length === prev.length ? prev : pruned;
      });
    }
  }, [db]);

  const fetchContacts = useCallback(async (opts?: { quiet?: boolean }) => {
    const quiet = opts?.quiet === true;
    const seq = ++fetchSeq.current;
    if (!quiet) setLoading(true);
    // The visible rows are about to change — drop any selection that
    // referred to the old page/search results so the bulk bar can't
    // act on rows the user can no longer see.
    if (!quiet) {
      setSelected(new Set());
      setAllMatching(false);
    }

    const term = searchTerm;
    const query = new URLSearchParams({ offset: String(page * PAGE_SIZE), limit: String(PAGE_SIZE), sort: sort.key, dir: sort.dir });
    if (segmentId) query.set('segmentId', segmentId);
    else if (listId) query.set('listId', listId);
    else if (selectedTagIds.length) query.set('tagIds', selectedTagIds.join(','));
    if (term) query.set('search', term.slice(0, 200));
    if (channelView) query.set('channel', channelView);
    if (subscribedOnly) query.set('subscribed', '1');
    if (ownerFilter) query.set('ownerId', ownerFilter);
    if (consentFilter) query.set('consent', consentFilter);
    if (leadFilter) query.set('lead', leadFilter);
    if (archivedView) query.set('archived', '1');
    const res = await authFetch(`/api/contacts/bulk/view?${query}`, { cache: 'no-store' }).catch(() => null);
    if (seq !== fetchSeq.current) return;
    const payload = res?.ok
      ? ((await res.json().catch(() => null)) as { contacts: ContactRow[]; total: number } | null)
      : null;
    if (seq !== fetchSeq.current) return;
    if (!payload) {
      setLoadError(true);
      setContacts([]);
      setLoading(false);
      return;
    }
    setLoadError(false);
    setTotalCount(payload.total);

    if (payload.contacts.length === 0) {
      setContacts([]);
      setLoading(false);
      return;
    }

    // Tags for these contacts
    const contactIds = payload.contacts.map((c) => c.id);
    const { data: contactTags } = await db
      .from('contact_tags')
      .select('contact_id, tag_id')
      .in('contact_id', contactIds);
    if (seq !== fetchSeq.current) return; // superseded by a newer fetch

    const tagsByContact: Record<string, string[]> = {};
    contactTags?.forEach((ct) => {
      if (!tagsByContact[ct.contact_id]) tagsByContact[ct.contact_id] = [];
      tagsByContact[ct.contact_id].push(ct.tag_id);
    });

    setContacts(payload.contacts.map((c) => ({
      ...c,
      tags: (tagsByContact[c.id] ?? []).map((tid) => tagsMap[tid]).filter(Boolean),
    })));
    setLoading(false);
  }, [db, page, searchTerm, selectedTagIds, segmentId, listId, tagsMap, channelView, subscribedOnly, ownerFilter, consentFilter, leadFilter, archivedView, sort]);

  // Stage 5: the Instagram status of the rows on screen, read from stored state.
  const contactIdsKey = contacts.map((c) => c.id).join(',');
  useEffect(() => {
    if (!instagramOn || !contactIdsKey) return;
    let live = true;
    authFetch(`/api/contacts/bulk/status?ids=${encodeURIComponent(contactIdsKey)}`, { cache: 'no-store' })
      .then(async (res) => {
        const body = res.ok ? ((await res.json()) as { statuses: Record<string, InstagramStatus> }) : null;
        if (live && body) setIgStatus(body.statuses);
      })
      .catch(() => {
        // The status is informational; the row shows none without it.
      });
    return () => {
      live = false;
    };
  }, [instagramOn, contactIdsKey]);

  const loadSegments = useCallback(async () => {
    try {
      const list = await fetchSegmentList();
      setSegments(list.segments);
      setRfmReady(list.rfmReady);
      setAudienceTools(list.audienceTools);
    } catch {
      toast.error(t('segments.loadFailed'));
    }
  }, [t]);

  const loadLists = useCallback(async () => {
    try {
      setLists(await fetchLists());
    } catch {
      toast.error(t('lists.loadFailed'));
    }
  }, [t]);

  useEffect(() => {
    loadSegments();
    loadLists();
  }, [loadSegments, loadLists]);

  function selectSegment(id: string) {
    setSegmentId(id);
    setListId('');
    setSelectedTagIds([]);
    setPage(0);
  }

  function selectList(id: string) {
    setListId(id);
    setSegmentId('');
    setSelectedTagIds([]);
    setPage(0);
  }


  /** The filters in use without the search text, as a saved view keeps them. */
  function viewFilters(): ContactView['filters'] {
    return {
      ...(segmentId ? { segmentId } : listId ? { listId } : selectedTagIds.length ? { tagIds: selectedTagIds } : {}),
      ...(channelView ? { channel: channelView } : {}),
      ...(subscribedOnly ? { subscribedOnly: true } : {}),
      ...(ownerFilter ? { ownerId: ownerFilter } : {}),
      ...(consentFilter ? { consent: consentFilter } : {}),
      ...(leadFilter ? { lead: leadFilter } : {}),
    };
  }

  /** The current view as a bulk scope (POST /api/contacts/bulk). */
  function viewScope() {
    // The term the visible rows were fetched for, so a bulk action matches what is on screen.
    return { ...viewFilters(), ...(archivedView ? { archived: true as const } : {}), ...(searchTerm ? { search: searchTerm.slice(0, 200) } : {}) };
  }

  /** Opens a saved view; null goes back to every contact and the member's usual table. The search box is emptied: no view holds its text. */
  function showView(saved: ContactViewDto | null) {
    const { lead, ...rest } = saved?.view.filters ?? {};
    const filters = lead && canUseLeads ? { ...rest, lead } : rest;
    setSearch('');
    setSearchTerm('');
    setSegmentId(rest.segmentId ?? '');
    setListId(rest.listId ?? '');
    setSelectedTagIds(rest.tagIds ?? []);
    setChannelView(rest.channel ?? '');
    setSubscribedOnly(rest.subscribedOnly ?? false);
    setOwnerFilter(rest.ownerId ?? '');
    setConsentFilter(rest.consent ?? '');
    setLeadFilter(filters === rest ? '' : lead ?? '');
    setArchivedView(false);
    showSort(saved?.view.sort ?? null);
    setPage(0);
    setOpenView(saved && {
      saved,
      view: { ...saved.view, filters },
      layout: saved.view.layout,
      columns: new Set(saved.view.columns),
      notes: [...saved.removed, ...(lead && !canUseLeads ? ['lead' as const] : [])],
    });
    // Made in another window after this page was loaded: read the names, so no filter works unseen.
    if (rest.tagIds?.some((id) => !tagsMap[id])) void fetchTags();
    if (rest.segmentId && !segments.some((s) => s.id === rest.segmentId)) void loadSegments();
    if (rest.listId && !lists.some((l) => l.id === rest.listId)) void loadLists();
  }

  /** A view that lost a filter can show many more contacts than the member expects, so it asks once more. */
  async function selectAllMatching() {
    if (openView?.notes.length && !(await confirm({
      title: t('selectAllMatching', { count: totalCount }),
      body: openView.notes.map((note) => tv(`notes.${note}`)).join(' '),
      focusCancel: true,
    }))) return;
    setAllMatching(true);
  }

  /**
   * Run a bulk action on every contact matching the current view. Returns
   * null (after telling the user) when it did not run; the server refuses
   * with 409 when the match count is no longer the one on screen.
   */
  async function runBulk(
    action: { type: 'add_to_list' | 'remove_from_list'; listId: string } | { type: 'add_tag'; tagId: string } | { type: 'delete' } | Stage5BulkAction,
    /** Act on these ticked rows instead of the whole view. */
    contactIds?: string[],
  ) {
    const scope = contactIds ? { contactIds } : viewScope();
    const res = await authFetch('/api/contacts/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope, action, expected: contactIds ? contactIds.length : totalCount }),
    }).catch(() => null);
    const payload = (await res?.json().catch(() => null)) as { changed?: number; matched?: number; error?: string } | null;
    if (res?.status === 409) {
      toast.error(t('bulkCountChanged'));
      fetchContacts();
      return null;
    }
    if (!res?.ok) throw new Error((res?.status === 429 ? tTags('tooFast') : payload?.error) || undefined);
    return { matched: payload?.matched ?? totalCount, changed: payload?.changed ?? 0 };
  }

  async function changeSelectedMembers(targetListId: string, mode: 'add' | 'remove') {
    const ids = [...selected];
    setListBusy(true);
    try {
      let count = ids.length;
      if (allMatching) {
        const done = await runBulk({ type: mode === 'add' ? 'add_to_list' : 'remove_from_list', listId: targetListId });
        if (!done) return;
        count = done.matched;
      } else {
        await changeListMembers(targetListId, { [mode]: ids });
      }
      const name = lists.find((l) => l.id === targetListId)?.name ?? '';
      toast.success(mode === 'add' ? t('lists.added', { count, name }) : t('lists.removed', { count }));
      setSelected(new Set());
      setAllMatching(false);
      loadLists();
      if (targetListId === listId) fetchContacts();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('lists.changeFailed'));
    } finally {
      setListBusy(false);
    }
  }

  async function openSegmentBuilder(segment: SegmentSummary | null, prefill: AudienceCondition[] | null = null) {
    // Recent campaigns that actually went out, for retargeting conditions.
    const { data: sent } = await db.from('broadcasts').select('id,name,channel')
      .in('status', ['sending', 'sent', 'failed']).order('created_at', { ascending: false }).limit(200);
    setCampaigns(sent ?? []);
    setEditingSegment(segment);
    setSegmentPrefill(prefill);
    setBuilderOpen(true);
  }

  async function exportCsv(query: string) {
    setExporting(true);
    try {
      const done = await downloadContactsCsv(query);
      if (!done.ok) toast.error(done.error || t('segments.exportFailed'));
    } finally {
      setExporting(false);
    }
  }

  useEffect(() => {
    fetchTags();
  }, [fetchTags]);

  useEffect(() => {
    if (sortReady) void fetchContacts();
  }, [fetchContacts, sortReady]);

  function openAddForm() {
    setEditContact(null);
    setEditContactTags([]);
    setFormOpen(true);
  }

  async function openEditForm(contact: Contact) {
    const { data } = await db
      .from('contact_tags')
      .select('*')
      .eq('contact_id', contact.id);
    setEditContact(contact);
    setEditContactTags(data ?? []);
    setFormOpen(true);
  }

  function confirmDelete(contact: Contact) {
    setDeleteTarget(contact);
    setDeleteConfirmOpen(true);
  }

  /** Close the panel when the contact it shows was deleted. */
  function closePanelIf(ids: string[]) {
    if (!selectedId || !ids.includes(selectedId)) return;
    const next = new URLSearchParams(searchParams.toString());
    next.delete('c');
    const query = next.toString();
    router.replace(query ? `/contacts?${query}` : '/contacts', { scroll: false });
  }

  async function setArchived(contact: Contact, on: boolean) {
    if (!(await archiveContact(contact.id, on))) return;
    closePanelIf([contact.id]);
    // The last row of a page is gone, so that page is empty now.
    if (contacts.length === 1 && page > 0) setPage(page - 1);
    else fetchContacts();
  }

  async function handleDelete() {
    if (!deleteTarget) return;
    setDeleting(true);

    const { error } = await db
      .from('contacts')
      .delete()
      .eq('id', deleteTarget.id);

    if (error) {
      toast.error(t('toastFailedDelete'));
    } else {
      toast.success(t('toastDeleted'));
      closePanelIf([deleteTarget.id]);
      fetchContacts();
    }

    setDeleting(false);
    setDeleteConfirmOpen(false);
    setDeleteTarget(null);
  }

  // Admins: full erasure (contact, media it sent, campaign and form data, raw webhook copies), queued server-side.
  async function handleErase() {
    if (!deleteTarget) return;
    setDeleting(true);
    const res = await authFetch(`/api/contacts/${deleteTarget.id}/erase`, { method: 'POST' }).catch(() => null);
    if (res?.ok) toast.success(t('toastEraseQueued'));
    else toast.error(t('toastEraseFailed'));
    setDeleting(false);
    setDeleteConfirmOpen(false);
    setDeleteTarget(null);
  }

  const allOnPageSelected =
    contacts.length > 0 && contacts.every((c) => selected.has(c.id));
  const someOnPageSelected = contacts.some((c) => selected.has(c.id));

  function toggleSelectAll() {
    setAllMatching(false);
    setSelected((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) {
        contacts.forEach((c) => next.delete(c.id));
      } else {
        contacts.forEach((c) => next.add(c.id));
      }
      return next;
    });
  }

  function toggleSelect(id: string) {
    setAllMatching(false);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleBulkDelete() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setDeleting(true);

    let error: unknown = null;
    let count = ids.length;
    if (allMatching) {
      try {
        const done = await runBulk({ type: 'delete' });
        if (!done) {
          setDeleting(false);
          setBulkDeleteOpen(false);
          return;
        }
        count = done.changed;
      } catch (err) {
        error = err;
      }
    } else {
      ({ error } = await db.from('contacts').delete().in('id', ids));
    }

    if (error) {
      toast.error(t('toastBulkFailedDelete'));
    } else {
      toast.success(t('toastBulkDeleted', { count }));
      closePanelIf(ids);
      setSelected(new Set());
      setAllMatching(false);
      fetchContacts();
    }

    setDeleting(false);
    setBulkDeleteOpen(false);
  }

  /** Bulk tagging, like CSV import, does not run tag_added automations. */
  async function addTagToSelected(tagId: string) {
    const ids = [...selected];
    setListBusy(true);
    try {
      let count = ids.length;
      if (allMatching) {
        const done = await runBulk({ type: 'add_tag', tagId });
        if (!done) return;
        count = done.matched;
      } else {
        const { error } = await db
          .from('contact_tags')
          .upsert(ids.map((contactId) => ({ contact_id: contactId, tag_id: tagId })), {
            onConflict: 'contact_id,tag_id',
            ignoreDuplicates: true,
          });
        if (error) throw error;
      }
      toast.success(t('tagAdded', { count }));
      setSelected(new Set());
      setAllMatching(false);
      fetchContacts();
    } catch {
      toast.error(t('tagFailed'));
    } finally {
      setListBusy(false);
    }
  }

  // The bulk bar acts on this many contacts.
  const selectionCount = allMatching ? totalCount : selected.size;

  /**
   * Server-side bulk actions (remove a tag, unsubscribe from Instagram, pause
   * automations, set a custom field, assign an owner): every matching contact,
   * or the ticked rows, with the same count check as the others.
   */
  async function runStage5Bulk(action: Stage5BulkAction, confirmed = false): Promise<boolean> {
    if (!confirmed && !(await confirm({ title: tb('confirm', { count: selectionCount }) }))) return false;
    setListBusy(true);
    try {
      const done = await runBulk(action, allMatching ? undefined : [...selected]);
      if (!done) return false;
      toast.success(tb('done', { count: done.matched }));
      setSelected(new Set());
      setAllMatching(false);
      fetchContacts();
      return true;
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : tb('failed'));
      return false;
    } finally {
      setListBusy(false);
    }
  }

  /** Puts the selection away or brings it back; the question says what happens to sequences and campaigns. */
  async function archiveSelected(on: boolean) {
    const open = selectedId;
    const touched = open !== null && (allMatching || selected.has(open));
    if (!(await confirm(on
      ? { title: tArchive('title', { count: selectionCount }), body: tArchive('body'), confirmLabel: tArchive('archive') }
      : { title: tArchive('restoreTitle', { count: selectionCount }), body: tArchive('restoreBody'), confirmLabel: tArchive('restore') }))) return;
    if (!(await runStage5Bulk({ type: on ? 'archive' : 'restore' }, true))) return;
    if (touched) closePanelIf([open]);
    setPage(0); // They left this view, so the page can be gone.
  }

  function openSetField() {
    setBulkFieldId('');
    setBulkFieldValue('');
    setSetFieldOpen(true);
  }

  const totalPages = Math.ceil(totalCount / PAGE_SIZE);
  const bulkField = customFields.find((f) => f.id === bulkFieldId);

  // Tag filter helpers. Every change resets to page 0 — the result set
  // shrinks/grows so page N may no longer be valid (mirrors the search box).
  const allTags = Object.values(tagsMap).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const tagGroups = groupTagsByCategory(allTags);
  const filtersOn = selectedTagIds.length > 0 || segmentId !== '' || listId !== ''
    || channelView !== '' || subscribedOnly || ownerFilter !== '' || consentFilter !== '' || leadFilter !== '' || archivedView;
  const hasActiveFilters = search.trim().length > 0 || filtersOn;
  const showChannelFilters = instagramOn || channelView !== '' || subscribedOnly;

  function toggleTagFilter(tagId: string) {
    setSelectedTagIds((prev) =>
      prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId]
    );
    setPage(0);
  }

  /** Every filter in use from the Filters panel (segment and list included); each shows as a chip. */
  const filterCount =
    (segmentId ? 1 : 0) + (listId ? 1 : 0)
    + selectedTagIds.length + (ownerFilter ? 1 : 0) + (consentFilter ? 1 : 0) + (leadFilter ? 1 : 0) + (channelView ? 1 : 0) + (subscribedOnly ? 1 : 0) + (archivedView ? 1 : 0);
  // A segment or list already decides who is shown, so tags apply only to everyone.
  const tagsLocked = segmentId !== '' || listId !== '';

  function clearFilters() {
    setSelectedTagIds([]);
    setSegmentId('');
    setListId('');
    setChannelView('');
    setSubscribedOnly(false);
    setOwnerFilter('');
    setConsentFilter('');
    setLeadFilter('');
    setArchivedView(false);
    setPage(0);
  }

  // The Filter builder: the same two-pane picker as the inbox list. Every option sets the page's own filter state.
  const resetPage = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setPage(0);
  };
  const ownerName = (id: string) => {
    if (id === 'none') return tr('owner.noOne');
    const member = members.find((m) => m.user_id === id);
    // A saved view can name a member who has left since.
    return member || members.length === 0 ? member?.full_name || tr('owner.unnamedMember') : tr('owner.formerMember');
  };
  const leadLabel = (value: LeadTemperature) => `${tAssess(`temperatureShort.${value}`)} (${LEAD_BOUNDS[value].join('–')})`;
  const filterCategories: FilterCategory[] = [
    {
      id: 'segment',
      label: t('segments.selectLabel'),
      icon: <Users />,
      options: [
        { id: '', label: t('segments.allContacts'), reset: true, selected: segmentId === '', onSelect: () => selectSegment('') },
        ...segments.map((sg) => ({ id: sg.id, label: sg.name, selected: segmentId === sg.id, onSelect: () => selectSegment(sg.id) })),
      ],
    },
    {
      id: 'list',
      label: t('lists.selectLabel'),
      icon: <List />,
      options: [
        { id: '', label: t('lists.none'), reset: true, selected: listId === '', onSelect: () => selectList('') },
        ...pickableLists(lists, [listId]).map((l) => ({ id: l.id, label: `${l.name} (${l.member_count})`, selected: listId === l.id, onSelect: () => selectList(l.id) })),
      ],
    },
    {
      id: 'owner',
      label: tr('filters.owner'),
      icon: <UserRound />,
      options: [
        { id: '', label: tr('filters.anyOwner'), reset: true, selected: ownerFilter === '', onSelect: () => resetPage(setOwnerFilter)('') },
        ...members.map((m) => ({
          id: m.user_id,
          label: m.full_name || tr('owner.unnamedMember'),
          selected: ownerFilter === m.user_id,
          onSelect: () => resetPage(setOwnerFilter)(m.user_id),
        })),
        { id: 'none', label: tr('owner.noOne'), selected: ownerFilter === 'none', onSelect: () => resetPage(setOwnerFilter)('none') },
      ],
    },
    {
      id: 'consent',
      label: tr('filters.consent'),
      icon: <ShieldCheck />,
      options: ([['', tr('filters.anyConsent')], ['opted_in', tr('filters.optedIn')], ['opted_out', tr('filters.optedOut')]] as const).map(([value, label]) => ({
        id: value,
        label,
        reset: value === '',
        selected: consentFilter === value,
        onSelect: () => resetPage(setConsentFilter)(value),
      })),
    },
    // Khaga's score, for the members who see the badges.
    ...(canUseLeads
      ? [
          {
            id: 'lead',
            label: tAssess('leadScore'),
            icon: <Flame />,
            options: [
              { id: '', label: tr('filters.anyScore'), reset: true, selected: leadFilter === '', onSelect: () => resetPage(setLeadFilter)('') },
              ...LEAD_TEMPERATURES.map((value) => ({
                id: value,
                label: leadLabel(value),
                selected: leadFilter === value,
                onSelect: () => resetPage(setLeadFilter)(value),
              })),
            ],
          },
        ]
      : []),
    ...(showChannelFilters
      ? [
          {
            id: 'channel',
            label: tc('channel'),
            icon: <AtSign />,
            options: ([['', tc('allChannels')], ['whatsapp', tc('hasWhatsApp')], ['instagram', tc('hasInstagram')]] as const).map(([value, label]) => ({
              id: value,
              label,
              reset: value === '',
              selected: channelView === value,
              onSelect: () => resetPage(setChannelView)(value),
            })),
          },
          {
            id: 'subscription',
            label: tc('instagramSubscriptionField'),
            icon: <BellOff />,
            options: [
              { id: 'any', label: tc('allChannels'), reset: true, selected: !subscribedOnly, onSelect: () => resetPage(setSubscribedOnly)(false) },
              { id: 'subscribed', label: tc('subscribedOnly'), selected: subscribedOnly, onSelect: () => resetPage(setSubscribedOnly)(true) },
            ],
          },
        ]
      : []),
    // A segment or list already decides who is shown, so tags apply only to everyone.
    ...(!tagsLocked && allTags.length > 0
      ? [
          {
            id: 'tags',
            label: t('tableColumns.tags'),
            icon: <TagIcon />,
            multi: true,
            options: tagGroups.flatMap((group) =>
              group.tags.map((tag) => ({
                id: tag.id,
                label: tag.name,
                section: tagGroups.length > 1 ? (group.category ?? t('otherTags')) : undefined,
                mark: <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: tag.color }} aria-hidden />,
                selected: selectedTagIds.includes(tag.id),
                onSelect: () => toggleTagFilter(tag.id),
              }))
            ),
          },
        ]
      : []),
    ...(archiveOn
      ? [
          {
            id: 'archived',
            label: tArchive('view'),
            icon: <Archive />,
            options: [
              { id: 'active', label: tArchive('active'), reset: true, selected: !archivedView, onSelect: () => resetPage(setArchivedView)(false) },
              { id: 'archived', label: tArchive('archived'), selected: archivedView, onSelect: () => resetPage(setArchivedView)(true) },
            ],
          },
        ]
      : []),
  ];

  // "Save as segment": only when every filter in use is a segment condition (owner, search and the archive are not).
  const segmentConditions = archivedView ? null : filtersAsSegmentConditions({
    tagIds: selectedTagIds,
    owner: ownerFilter,
    consent: consentFilter,
    lead: leadFilter,
    channel: channelView,
    subscribedOnly,
    search,
    viewLocked: tagsLocked,
  });

  function sortBy(key: ContactSort, dir?: 'asc' | 'desc') {
    pickSort({ key, dir: dir ?? (sort.key === key ? (sort.dir === 'asc' ? 'desc' : 'asc') : defaultDir(key)) });
    setPage(0);
  }

  const sortLabel = (key: ContactSort) => tr(`sort.${key}`);
  const columnLabel = (column: ContactColumn) =>
    column === 'tags' ? t('tableColumns.tags') : column === 'email' || column === 'company' ? tr(`fields.${column}`) : tr(`columns.${column}`);
  const show = (column: ContactColumn) => visibleColumns.has(column);

  /** A sortable column header (aria-sort names the order). */
  function sortHead(id: ContactSort, label: string, className?: string) {
    const on = sort.key === id;
    return (
      <TableHead className={cn(TH, className)} aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
        <button
          type="button"
          onClick={() => sortBy(id)}
          className={cn('inline-flex max-w-full items-center gap-1 rounded-md hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50', on && 'text-foreground')}
        >
          <span className="truncate">{label}</span>
          {on && (sort.dir === 'asc' ? <ArrowUp className="size-3 shrink-0" aria-hidden /> : <ArrowDown className="size-3 shrink-0" aria-hidden />)}
        </button>
      </TableHead>
    );
  }
  const selectedId = (() => { const c = searchParams.get('c'); return c && UUID.test(c) ? c : null; })();

  /** From xl a row opens in the panel beside the list (?c=); below that it opens the full page. */
  function contactUrl(id: string) {
    const next = new URLSearchParams(searchParams.toString());
    next.set('c', id);
    return `/contacts?${next.toString()}`;
  }
  function openContact(e: React.MouseEvent, id: string) {
    if (selectMode && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
      e.preventDefault();
      toggleSelect(id);
      return;
    }
    if (!isWide || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    router.replace(contactUrl(id), { scroll: false });
  }
  function openContactById(id: string) {
    if (isWide) router.replace(contactUrl(id), { scroll: false });
    else router.push(`/contacts/${id}`);
  }

  const exportQuery = archivedView ? 'archived=1' : segmentId ? `segmentId=${segmentId}` : listId ? `listId=${listId}` : '';

  return (
    <div data-support-area="contacts.page" className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="contacts-people">
      <h1 className="sr-only">{t('title')}</h1>
      {/* One line: search, one Filters panel (segment, list, tags, owner, consent, channel) and one View menu,
          then the ... menu and Add contact. The filters in use show underneath as chips, each removable on its own. */}
      <div data-tuck="" data-support-area="contacts.toolbar" className="border-border shrink-0 space-y-2 border-b px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* With the saved views the bar is fuller: it wraps before the search box gets too narrow. */}
          <div className={cn('relative min-w-0 flex-1 max-sm:-order-2 sm:max-w-sm', contactTools && 'sm:min-w-32')}>
            <Search className="pointer-events-none absolute start-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={search}
              aria-label={t('searchPlaceholder')}
              onChange={(e) => {
                setSearch(e.target.value);
                // Reset pagination when the query changes — the result
                // set shrinks/grows, page N may no longer be valid.
                setPage(0);
              }}
              placeholder={t('searchPlaceholder')}
              className="h-9 rounded-xl border-transparent bg-muted ps-10 text-foreground placeholder:text-muted-foreground focus-visible:bg-card"
            />
          </div>

          <InboxFilterPicker
            categories={filterCategories}
            activeCount={filterCount}
            onClear={clearFilters}
            label={tr('filters.title')}
            doneLabel={tr('filters.done')}
            save={canEdit && segmentConditions ? { label: tr('filters.saveSegment'), onSave: () => void openSegmentBuilder(null, segmentConditions) } : null}
          />

          {/* No view keeps "archived", so none is saved or changed while it is on. */}
          {contactTools && !archivedView && (
            <ContactViewsMenu
              open={openView}
              setOpen={setOpenView}
              current={{ filters: viewFilters(), sort, columns: CONTACT_COLUMNS.filter(show), layout }}
              searching={search.trim() !== ''}
              onShow={showView}
              className={CHIP}
            />
          )}

          {/* Lead score, one press away; the same choice is in the Filters panel. */}
          {canUseLeads && (
            <DropdownMenu>
              <DropdownMenuTrigger
                data-lead-filter
                render={
                  <button
                    type="button"
                    aria-label={leadFilter ? `${tAssess('leadScore')}: ${leadLabel(leadFilter)}` : tAssess('leadScore')}
                    className={cn(CHIP, 'inline-flex items-center gap-1.5', leadFilter && 'bg-primary/10 text-primary hover:bg-primary/15 border-transparent font-medium')}
                  />
                }
              >
                <Flame className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate max-[379px]:hidden">{leadFilter ? tAssess(`temperature.${leadFilter}`) : tAssess('leadScore')}</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="bg-popover border-border w-52">
                <DropdownMenuRadioGroup value={leadFilter} onValueChange={(value) => resetPage(setLeadFilter)(value as '' | LeadTemperature)}>
                  <DropdownMenuRadioItem value="" closeOnClick>{tr('filters.anyScore')}</DropdownMenuRadioItem>
                  {LEAD_TEMPERATURES.map((value) => {
                    const { icon: Icon, chip } = TEMPERATURE_STYLE[value];
                    return (
                      <DropdownMenuRadioItem key={value} value={value} closeOnClick>
                        <span aria-hidden className={cn('grid size-6 place-items-center rounded-full ring-1', chip)}><Icon className="size-3.5 text-inherit!" /></span>
                        {leadLabel(value)}
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {/* One View menu: how the list is ordered. */}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<button type="button" className={cn(CHIP, 'inline-flex items-center gap-1.5')} aria-label={tr('view')} />}
            >
              <ArrowUpDown className="size-3.5" aria-hidden />
              <span className="max-sm:hidden">{tr('view')}</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="bg-popover border-border w-52">
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>{tr('sortBy')}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="bg-popover border-border">
                  <DropdownMenuRadioGroup value={sort.key} onValueChange={(value) => sortBy(value as ContactSort, defaultDir(value as ContactSort))}>
                    {CONTACT_SORT_KEYS.map((key) => (
                      <DropdownMenuRadioItem key={key} value={key}>{sortLabel(key)}</DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator className="bg-border" />
                  <DropdownMenuItem onClick={() => sortBy(sort.key, sort.dir === 'asc' ? 'desc' : 'asc')}>
                    {sort.dir === 'asc' ? <ArrowUp className="size-4" /> : <ArrowDown className="size-4" />}
                    {tr('sort.reverse')}
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              {tableMode && (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>{tr('columns.picker')}</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="bg-popover border-border w-48">
                    {CONTACT_COLUMNS.map((column) => (
                      <DropdownMenuCheckboxItem
                        key={column}
                        checked={visibleColumns.has(column)}
                        onCheckedChange={(checked) => void setVisibleColumns(column, checked === true).then((saved) => { if (!saved) toast.error(tr('columns.saveFailed')); })}
                      >
                        {columnLabel(column)}
                      </DropdownMenuCheckboxItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Table or list, one press each. */}
          <SegmentedControl
            size="sm"
            aria-label={tr('view')}
            value={layout}
            onValueChange={setLayout}
            options={[
              { value: 'table', label: <><Table2 className="size-4" aria-hidden /><span className="sr-only">{tr('layoutTable')}</span></> },
              { value: 'list', label: <><List className="size-4" aria-hidden /><span className="sr-only">{tr('layoutList')}</span></> },
            ]}
          />
          {/* Phones: search, ... and + share the first line. */}
          <div data-mobile-bar="" className="max-sm:-order-1 sm:contents">
          <ContactsHeader
            primaryAction={
              <>
                {showsExport && !canExport && <UpgradeBadge />}
                <GatedButton
                  canAct={canEdit}
                  gateReason={tGate('reasons.addOrImportContacts')}
                  onClick={openAddForm}
                >
                  <Plus className="size-4" />
                  {t('addContactBtn')}
                </GatedButton>
              </>
            }
            moreActions={[
              ...(canEdit ? [{ label: t('lists.newList'), icon: List, onSelect: () => setNewListOpen(true) }] : []),
              { label: t('importBtn'), icon: Upload, disabled: !canEdit, onSelect: () => setImportOpen(true) },
              ...(showsExport
                ? [{
                    label: archivedView ? tArchive('exportAll') : segmentId ? t('segments.exportSegment') : listId ? t('lists.exportList') : t('segments.exportAll'),
                    icon: Download,
                    disabled: exporting || !canExport,
                    onSelect: () => exportCsv(exportQuery),
                  }]
                : []),
              // Find duplicates and merge are for admins and owners.
              ...(canEditSettings ? [{ label: tDup('findDuplicates'), icon: UsersRound, href: '/contacts/duplicates' }] : []),
            ]}
          />
          </div>
          <span aria-hidden className="-order-1 h-0 basis-full sm:hidden" />
        </div>

        {/* The filters in use, each removable on its own. A segment or list chip links to its own page, where it is edited. */}
        {filterCount > 0 && (
          <div className="flex flex-wrap items-center gap-1.5" data-active-filters data-support-area="contacts.toolbar.active-filters">
            {segmentId && (
              <FilterChip
                label={`${t('segments.selectLabel')}: ${segments.find((s) => s.id === segmentId)?.name ?? ''}`}
                href="/contacts/segments"
                hrefLabel={tr('filters.openSegments')}
                onRemove={() => selectSegment('')}
                removeLabel={tr('filters.clear')}
              />
            )}
            {listId && (
              <FilterChip
                label={`${t('lists.selectLabel')}: ${lists.find((l) => l.id === listId)?.name ?? ''}`}
                href="/contacts/lists"
                hrefLabel={tr('filters.openLists')}
                onRemove={() => selectList('')}
                removeLabel={tr('filters.clear')}
              />
            )}
            {ownerFilter && (
              <FilterChip
                label={`${tr('filters.owner')}: ${ownerName(ownerFilter)}`}
                onRemove={() => { setOwnerFilter(''); setPage(0); }}
                removeLabel={tr('filters.clear')}
              />
            )}
            {consentFilter && (
              <FilterChip
                label={consentFilter === 'opted_in' ? tr('filters.optedIn') : tr('filters.optedOut')}
                onRemove={() => { setConsentFilter(''); setPage(0); }}
                removeLabel={tr('filters.clear')}
              />
            )}
            {leadFilter && (
              <FilterChip
                label={`${tAssess('leadScore')}: ${leadLabel(leadFilter)}`}
                onRemove={() => { setLeadFilter(''); setPage(0); }}
                removeLabel={tr('filters.clear')}
              />
            )}
            {channelView && (
              <FilterChip
                label={channelView === 'whatsapp' ? tc('hasWhatsApp') : tc('hasInstagram')}
                onRemove={() => { setChannelView(''); setPage(0); }}
                removeLabel={tr('filters.clear')}
              />
            )}
            {subscribedOnly && (
              <FilterChip label={tc('subscribedOnly')} onRemove={() => { setSubscribedOnly(false); setPage(0); }} removeLabel={tr('filters.clear')} />
            )}
            {archivedView && (
              <FilterChip label={tArchive('archived')} onRemove={() => { setArchivedView(false); setPage(0); }} removeLabel={tr('filters.clear')} />
            )}
            {selectedTagIds.map((id) => {
              const tag = tagsMap[id];
              if (!tag) return null;
              return (
                <FilterChip
                  key={id}
                  label={tag.name}
                  dot={tag.color}
                  onRemove={() => toggleTagFilter(id)}
                  removeLabel={tr('filters.clear')}
                  removeAria={t('removeTagFilter', { name: tag.name })}
                />
              );
            })}
            {filterCount > 1 && (
              <button type="button" onClick={clearFilters} className="h-8 rounded-lg px-2 text-[13px] text-muted-foreground transition-colors duration-150 hover:text-foreground">
                {t('clearAll')}
              </button>
            )}
          </div>
        )}
        {openView && <ContactViewNotes notes={openView.notes} onDismiss={() => setOpenView({ ...openView, notes: [] })} />}
      </div>


      <div className="flex min-h-0 flex-1">
        <section
          ref={listRef}
          aria-label={tr('title')}
          data-contact-list
          className={cn('flex min-h-0 min-w-0 flex-1 flex-col', !tableMode && 'xl:w-[380px] xl:flex-none xl:border-e xl:border-border')}
        >
      {/* Bulk action bar: shown once rows are ticked, at the top of the list.
          The everyday actions sit on the bar; the rest wait under More. */}
      {selected.size > 0 && (
        <div
          role="toolbar"
          aria-label={t('selectedCount', { count: selectionCount })}
          data-support-area="contacts.bulk-actions"
          className="mx-2 mt-2 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-border bg-card py-1.5 ps-2 pe-1.5 shadow-sm"
        >
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => {
              setSelected(new Set());
              setAllMatching(false);
            }}
            aria-label={t('clearSelection')}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-4" />
          </Button>
          <p className="text-[13px] font-semibold tabular-nums text-foreground">
            {allMatching
              ? t('allMatchingSelected', { count: totalCount })
              : t('selectedCount', { count: selected.size })}
          </p>
          {!allMatching && allOnPageSelected && totalCount > contacts.length && (
            <button
              type="button"
              onClick={() => void selectAllMatching()}
              className="text-[13px] text-primary underline-offset-2 hover:underline"
            >
              {t('selectAllMatching', { count: totalCount })}
            </button>
          )}
          <div className="ms-auto flex flex-wrap items-center gap-1.5">
            {canEdit && allTags.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="outline" size="sm" disabled={listBusy} />}>
                  <TagIcon className="size-4" />
                  {t('addTag')}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-72 overflow-y-auto bg-popover border-border">
                  {allTags.map((tag) => (
                    <DropdownMenuItem key={tag.id} onClick={() => addTagToSelected(tag.id)}>
                      <span className="size-2 rounded-full" style={{ backgroundColor: tag.color }} />
                      {tag.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {canEdit && pickableLists(lists).length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="outline" size="sm" disabled={listBusy} />}>
                  <List className="size-4" />
                  {t('lists.addToList')}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="bg-popover border-border">
                  {pickableLists(lists).map((l) => (
                    <DropdownMenuItem key={l.id} onClick={() => changeSelectedMembers(l.id, 'add')}>
                      {l.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {canEdit && listId && (
              <Button variant="outline" size="sm" disabled={listBusy} onClick={() => changeSelectedMembers(listId, 'remove')}>
                <X className="size-4" />
                {t('lists.removeFromList')}
              </Button>
            )}
            {showsExport && canExport && !allMatching && (
              <Button variant="outline" size="sm" disabled={exporting} onClick={() => exportCsv(`ids=${[...selected].join(',')}`)}>
                <Download className="size-4" />
                {tr('bulk.export')}
              </Button>
            )}
            {canEdit && archivedView && (
              <Button variant="outline" size="sm" disabled={listBusy} onClick={() => void archiveSelected(false)}>
                <ArchiveRestore className="size-4" />
                {tArchive('restore')}
              </Button>
            )}
            {canEdit && (
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="outline" size="sm" disabled={listBusy} aria-label={tr('bulk.moreLabel')} />}>
                  <MoreHorizontal className="size-4" />
                  <span className="hidden sm:inline">{tr('bulk.more')}</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56 bg-popover border-border">
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <UserPlus className="size-4" />
                      {tr('bulk.assignOwner')}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-h-72 overflow-y-auto bg-popover border-border">
                      {members.map((m) => (
                        <DropdownMenuItem key={m.user_id} onClick={() => void runStage5Bulk({ type: 'assign_owner', ownerId: m.user_id })}>
                          <UserRound className="size-4" />
                          {m.full_name || tr('owner.unnamedMember')}
                        </DropdownMenuItem>
                      ))}
                      <DropdownMenuSeparator className="bg-border" />
                      <DropdownMenuItem onClick={() => void runStage5Bulk({ type: 'assign_owner', ownerId: null })}>
                        {tr('owner.noOne')}
                      </DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  {allTags.length > 0 && (
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger>
                        <TagIcon className="size-4" />
                        {tb('removeTag')}
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="max-h-72 overflow-y-auto bg-popover border-border">
                        {allTags.map((tag) => (
                          <DropdownMenuItem key={tag.id} onClick={() => void runStage5Bulk({ type: 'remove_tag', tagId: tag.id })}>
                            <span className="size-2 rounded-full" style={{ backgroundColor: tag.color }} />
                            {tag.name}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  )}
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <PauseCircle className="size-4" />
                      {tb('pauseAutomations')}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="bg-popover border-border">
                      {PAUSE_MINUTES_CHOICES.map((minutes) => (
                        <DropdownMenuItem key={String(minutes)} onClick={() => void runStage5Bulk({ type: 'pause_automations', minutes })}>
                          {tPause(`choices.${minutes === null ? 'forever' : String(minutes)}`)}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuItem onClick={openSetField}>
                    <SlidersHorizontal className="size-4" />
                    {tb('setField')}
                  </DropdownMenuItem>
                  {instagramOn && (
                    <DropdownMenuItem onClick={() => void runStage5Bulk({ type: 'unsubscribe_instagram' })}>
                      <BellOff className="size-4" />
                      {tb('unsubscribeInstagram')}
                    </DropdownMenuItem>
                  )}
                  {/* No archived contact can join one. */}
                  {bulkSequenceOn && canUseSequences && !archivedView && (
                    <DropdownMenuItem onClick={() => setBulkSequence({ scope: allMatching ? viewScope() : { contactIds: [...selected] }, count: selectionCount })}>
                      <ListPlus className="size-4" />
                      {tSequence('action')}
                    </DropdownMenuItem>
                  )}
                  {archiveOn && !archivedView && (
                    <DropdownMenuItem onClick={() => void archiveSelected(true)}>
                      <Archive className="size-4" />
                      {tArchive('archive')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <GatedButton
              variant="destructive"
              size="sm"
              canAct={canEdit}
              gateReason={tGate('reasons.deleteContacts')}
              onClick={() => setBulkDeleteOpen(true)}
              aria-label={t('deleteSelected')}
            >
              <Trash2 className="size-4" />
              <span className="hidden sm:inline">{t('deleteSelected')}</span>
            </GatedButton>
          </div>
        </div>
      )}


          {!tableMode && !loading && !loadError && contacts.length > 0 && (
            <div className="flex h-10 shrink-0 items-center gap-2.5 border-b border-separator ps-[1.125rem] pe-2 text-[13px]">
              {selecting && (
                <label className="grid w-9 shrink-0 cursor-pointer place-items-center self-stretch">
                  <Checkbox
                    checked={allOnPageSelected}
                    indeterminate={!allOnPageSelected && someOnPageSelected}
                    onCheckedChange={toggleSelectAll}
                    aria-label={t('selectAllOnPage')}
                    className={ROUND_TICK}
                  />
                </label>
              )}
              <span className="min-w-0 flex-1 truncate tabular-nums text-muted-foreground">{tr('countLabel', { count: totalCount })}</span>
              <Button
                variant="ghost"
                size="sm"
                className="text-primary hover:text-primary"
                onClick={() => {
                  setSelectMode(!selecting);
                  if (selecting) {
                    setAllMatching(false);
                    setSelected(new Set());
                  }
                }}
              >
                {selecting ? tList('done') : tList('select')}
              </Button>
            </div>
          )}
          {/* Contact rows: kept out of Khaga Support notes and screenshots. */}
          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto" data-support-area="contacts.table" data-support-redact="">
            {loading ? (
              <PageLoading rows={8} />
            ) : loadError ? (
              <div className="p-4"><InlineError message={t('toastFailedLoad')} onRetry={() => void fetchContacts()} /></div>
            ) : contacts.length === 0 ? (
              <EmptyState
                icon={hasActiveFilters ? Search : Users}
                title={hasActiveFilters ? t('noContactsMatch') : t('noContactsYet')}
                className="py-16"
                action={hasActiveFilters ? (
                  <Button variant="outline" onClick={() => { clearFilters(); setSearch(''); }}>
                    {tr('filters.clearAll')}
                  </Button>
                ) : (
                  <GatedButton
                    canAct={canEdit}
                    gateReason={tGate('reasons.addOrImportContacts')}
                    variant="outline"
                    onClick={openAddForm}
                  >
                    <Plus className="size-4" />
                    {t('addFirstContact')}
                  </GatedButton>
                )}
              />
            ) : tableMode ? (
              <Table className="table-fixed">
                <TableHeader className="bg-card sticky top-0 z-10">
                  <TableRow className="border-border bg-muted/50 hover:bg-muted/50">
                    <TableHead className="h-11 w-12 ps-4">
                      <Checkbox
                        checked={allOnPageSelected}
                        indeterminate={!allOnPageSelected && someOnPageSelected}
                        onCheckedChange={toggleSelectAll}
                        disabled={contacts.length === 0}
                        aria-label={t('selectAllOnPage')}
                      />
                    </TableHead>
                    {sortHead('name', t('tableColumns.name'))}
                    {show('channels') && <TableHead className={cn(TH, 'hidden w-[20%] truncate sm:table-cell')}>{tr('columns.channels')}</TableHead>}
                    {show('tags') && <TableHead className={cn(TH, 'hidden w-[15%] truncate md:table-cell')}>{t('tableColumns.tags')}</TableHead>}
                    {show('owner') && sortHead('owner', tr('columns.owner'), 'hidden w-[12%] lg:table-cell')}
                    {show('city') && sortHead('city', tr('columns.city'), 'hidden w-[10%] xl:table-cell')}
                    {show('lastSeen') && sortHead('seen', tr('columns.lastSeen'), 'hidden w-[10%] xl:table-cell')}
                    {show('email') && <TableHead className={cn(TH, 'hidden w-[15%] truncate lg:table-cell')}>{tr('fields.email')}</TableHead>}
                    {show('company') && <TableHead className={cn(TH, 'hidden w-[12%] truncate lg:table-cell')}>{tr('fields.company')}</TableHead>}
                    {show('created') && sortHead('created', tr('columns.created'), 'hidden w-[10%] xl:table-cell')}
                    <TableHead className="w-12"><span className="sr-only">{tr('columns.actions')}</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {contacts.map((contact) => {
                    const label = contactLabel(contact);
                    const sub = contact.email || contact.city || '';
                    return (
                      <TableRow
                        key={contact.id}
                        data-contact-row
                        data-state={selected.has(contact.id) ? 'selected' : undefined}
                        className="h-14 cursor-pointer border-border transition-colors duration-150 hover:bg-muted/40 data-[state=selected]:bg-primary/5"
                        onClick={() => router.push(`/contacts/${contact.id}`)}
                      >
                        <TableCell className="ps-4" onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            checked={selected.has(contact.id)}
                            onCheckedChange={() => toggleSelect(contact.id)}
                            aria-label={t('selectContact', { name: label })}
                          />
                        </TableCell>
                        <TableCell className="min-w-0 font-medium text-foreground">
                          <Link
                            href={`/contacts/${contact.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className="flex min-w-0 items-center gap-3 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                          >
                            <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold', avatarTone(label))}>
                              {contactInitials(contact)}
                            </span>
                            <span className="flex min-w-0 flex-col">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span className="truncate text-[14px] font-semibold">
                                  {safeName(contact.name) ? <Bdi>{contact.name}</Bdi> : <span className="font-normal italic text-muted-foreground">{contact.on_messenger ? tList('facebookUser') : t('unnamed')}</span>}
                                </span>
                                <LeadScoreCell entry={leadScores[contact.id]} />
                              </span>
                              {/* From xl the City column shows it already. */}
                              {sub && <span className={cn('truncate text-xs font-normal text-muted-foreground', !contact.email && show('city') && 'xl:hidden')}>{sub}</span>}
                              {/* Narrow screens: the hidden Channels and Tags columns, stacked under the name. */}
                              {(contact.phone || contact.instagram_username || contact.opted_out_at || contact.blocked_at) && (
                                <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-normal text-muted-foreground sm:hidden">
                                  {(contact.phone || contact.instagram_username) && (
                                    <span className="min-w-0 truncate tabular-nums"><Ltr>{contact.phone || `@${contact.instagram_username}`}</Ltr></span>
                                  )}
                                  {contact.opted_out_at && <span className="text-amber-700 dark:text-amber-300">{tr('badges.optedOut')}</span>}
                                  {contact.blocked_at && <span className="text-destructive">{tr('badges.blocked')}</span>}
                                </span>
                              )}
                            </span>
                          </Link>
                        </TableCell>
                        {show('channels') && (
                          <TableCell className="hidden min-w-0 sm:table-cell">
                            <div className="flex min-w-0 flex-col gap-1 text-[13px] text-foreground/80">
                              {contact.phone && (
                                <span className="inline-flex min-w-0 items-center gap-2 tabular-nums">
                                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                                  <span className="truncate"><Ltr>{contact.phone}</Ltr></span>
                                </span>
                              )}
                              {!contact.phone && contact.wa_user_id && (
                                <span className="inline-flex min-w-0 items-center gap-2">
                                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                                  <span className="truncate">{contact.wa_username ? `@${contact.wa_username}` : tr('whatsappUser')}</span>
                                </span>
                              )}
                              {contact.instagram_username && (
                                <span className="inline-flex min-w-0 items-center gap-2">
                                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-pink-500" />
                                  <span className="truncate">@{contact.instagram_username}</span>
                                </span>
                              )}
                              <span className="flex flex-wrap gap-1">
                                {contact.opted_out_at && (
                                  <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">{tr('badges.optedOut')}</span>
                                )}
                                {contact.blocked_at && (
                                  <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">{tr('badges.blocked')}</span>
                                )}
                                {instagramOn && igStatus[contact.id] && igStatus[contact.id] !== 'none' && (
                                  <span
                                    data-testid="contact-instagram-status"
                                    className={cn('rounded-full px-2 py-0.5 text-xs font-medium',
                                      igStatus[contact.id] === 'subscribed'
                                        ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                        : 'bg-muted text-muted-foreground')}
                                  >
                                    {tcs('instagram')}: {igStatus[contact.id] === 'subscribed' ? tcs('subscribed') : tcs('unsubscribed')}
                                  </span>
                                )}
                              </span>
                            </div>
                          </TableCell>
                        )}
                        {show('tags') && (
                          <TableCell className="hidden md:table-cell">
                            <div className="flex flex-wrap items-center gap-1">
                              {contact.tags && contact.tags.length > 0 ? (
                                contact.tags.slice(0, 3).map((tag) => (
                                  <span key={tag.id} title={(contactTools && tag.description) || undefined} className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground">
                                    <TagMark tag={tag} />
                                    <span className="truncate">{tag.name}</span>
                                  </span>
                                ))
                              ) : (
                                <span aria-hidden className="text-xs text-muted-foreground">—</span>
                              )}
                              {contact.tags && contact.tags.length > 3 && (
                                <span className="text-xs tabular-nums text-muted-foreground">+{contact.tags.length - 3}</span>
                              )}
                            </div>
                          </TableCell>
                        )}
                        {show('owner') && (
                          <TableCell className="hidden text-[13px] lg:table-cell">
                            {contact.owner_id ? (
                              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                                <span aria-hidden className={cn('flex size-5 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold', avatarTone(contact.owner_name || contact.owner_id))}>
                                  {initials(contact.owner_name || '')}
                                </span>
                                <span className="truncate">{contact.owner_name || tr('owner.formerMember')}</span>
                              </span>
                            ) : (
                              <span className="text-muted-foreground">{tr('owner.noOne')}</span>
                            )}
                          </TableCell>
                        )}
                        {show('city') && (
                          <TableCell className="hidden truncate text-[13px] text-muted-foreground xl:table-cell">
                            {contact.city || <span aria-hidden>—</span>}
                          </TableCell>
                        )}
                        {show('lastSeen') && (
                          <TableCell className="hidden truncate text-[13px] tabular-nums text-muted-foreground xl:table-cell">
                            {contact.last_seen_at ? formatLastSeen(contact.last_seen_at, locale, timeZone, tr) : <span aria-hidden>—</span>}
                          </TableCell>
                        )}
                        {show('email') && (
                          <TableCell className="hidden truncate text-[13px] text-muted-foreground lg:table-cell">
                            {contact.email || <span aria-hidden>—</span>}
                          </TableCell>
                        )}
                        {show('company') && (
                          <TableCell className="hidden truncate text-[13px] text-muted-foreground lg:table-cell">
                            {contact.company || <span aria-hidden>—</span>}
                          </TableCell>
                        )}
                        {show('created') && (
                          <TableCell className="hidden truncate text-[13px] tabular-nums text-muted-foreground xl:table-cell">
                            {formatDay(contact.created_at, locale, timeZone)}
                          </TableCell>
                        )}
                        <TableCell className="pe-3 text-end" onClick={(e) => e.stopPropagation()}>
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" aria-label={t('rowActions', { name: label })} />}
                            >
                              <MoreHorizontal className="size-4" />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="bg-popover border-border">
                              <DropdownMenuItem onClick={() => router.push(`/contacts/${contact.id}`)}>
                                <UserRound className="size-4" />
                                {tr('row.open')}
                              </DropdownMenuItem>
                              <MessageMenuItem contactId={contact.id} />
                              <DropdownMenuItem onClick={() => openEditForm(contact)}>
                                <Pencil className="size-4" />
                                {t('editAction')}
                              </DropdownMenuItem>
                              <DropdownMenuSeparator className="bg-border" />
                              {archiveOn && canEdit && (
                                <DropdownMenuItem onClick={() => void setArchived(contact, !contact.archived_at)}>
                                  {contact.archived_at ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
                                  {contact.archived_at ? tArchive('restore') : tArchive('archive')}
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuItem variant="destructive" onClick={() => confirmDelete(contact)}>
                                <Trash2 className="size-4" />
                                {t('deleteAction')}
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            ) : (
              <ul className="p-2">
                {contacts.map((contact) => {
                  const label = contactLabel(contact);
                  const handle = contact.phone || (contact.instagram_username ? `@${contact.instagram_username}` : contact.wa_username ? `@${contact.wa_username}` : contact.wa_user_id ? tr('whatsappUser') : '');
                  const sub = [handle, contact.email || contact.city].filter(Boolean).join(' · ');
                  const current = isWide && selectedId === contact.id;
                  // While selecting, only ticked rows are filled, so the open contact never looks ticked.
                  const open = current && !selecting;
                  const igState = instagramOn ? igStatus[contact.id] : undefined;
                  const tags = contact.tags ?? [];
                  // On the open row every word is the row's own text colour, so it reads on the fill.
                  const quiet = open ? 'text-primary-foreground' : 'text-muted-foreground';
                  return (
                    <li
                      key={contact.id}
                      data-contact-row
                      data-open={open || undefined}
                      data-state={selected.has(contact.id) ? 'selected' : undefined}
                      className={cn(
                        'group/row relative flex items-center gap-1 rounded-[10px] py-2 ps-2.5 pe-1.5 transition-colors duration-150',
                        // The line between rows starts at the name and steps aside for a filled row.
                        'after:pointer-events-none after:absolute after:bottom-0 after:start-14 after:end-2.5 after:h-px after:bg-separator last:after:hidden hover:after:opacity-0 data-open:after:opacity-0 has-[+[data-open]]:after:opacity-0 has-[+:hover]:after:opacity-0',
                        // The dark blue accent is too light for small white text, so there the row takes the Mac's own dark selection blue.
                        open ? 'bg-primary text-primary-foreground dark:in-data-[theme=blue]:bg-[#0059d1]' : selected.has(contact.id) ? 'bg-primary/10' : 'hover:bg-muted/70'
                      )}
                    >
                      {/* The tick takes the picture's place: under the pointer, from the keyboard, or while selecting. */}
                      <label
                        data-tick
                        className={cn(
                          'absolute start-2.5 top-1/2 z-1 grid size-9 -translate-y-1/2 cursor-pointer place-items-center transition-opacity duration-150',
                          !selecting && 'opacity-0 hover:opacity-100 has-[:focus-visible]:opacity-100 pointer-coarse:pointer-events-none'
                        )}
                      >
                        <Checkbox
                          checked={selected.has(contact.id)}
                          onCheckedChange={() => toggleSelect(contact.id)}
                          aria-label={t('selectContact', { name: label })}
                          className={ROUND_TICK}
                        />
                      </label>
                      <Link
                        href={`/contacts/${contact.id}`}
                        onClick={(e) => openContact(e, contact.id)}
                        aria-current={current ? 'true' : undefined}
                        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                      >
                        <span
                          aria-hidden
                          className={cn(
                            'flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold transition-opacity duration-150',
                            open ? 'bg-primary-foreground/20 text-primary-foreground' : avatarTone(label),
                            selecting ? 'opacity-0' : 'group-has-[[data-tick]:hover]/row:opacity-0 group-has-[[data-tick]_:focus-visible]/row:opacity-0'
                          )}
                        >
                          {contactInitials(contact)}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className={cn('truncate text-[14px] font-semibold', open ? 'text-primary-foreground' : 'text-foreground')}>
                              {safeName(contact.name) ? <Bdi>{contact.name}</Bdi> : <span className={cn('font-normal italic', quiet)}>{contact.on_messenger ? tList('facebookUser') : t('unnamed')}</span>}
                            </span>
                            <span className={cn('contents', open && '**:data-lead-temperature:bg-primary-foreground/20! **:data-lead-temperature:text-primary-foreground! **:data-lead-temperature:ring-primary-foreground/40!')}>
                              <LeadScoreCell entry={leadScores[contact.id]} />
                            </span>
                            {contact.opted_out_at && <span className={cn('shrink-0 text-xs', open ? quiet : 'text-amber-700 dark:text-amber-300')}>{tr('badges.optedOut')}</span>}
                            {contact.blocked_at && <span className={cn('shrink-0 text-xs', open ? quiet : 'text-destructive')}>{tr('badges.blocked')}</span>}
                            {tags.length > 0 && (
                              <span className={cn('ms-auto flex max-w-[45%] shrink-0 items-center gap-1.5 ps-1 text-xs', quiet)} title={tags.map((tag) => tag.name).join(', ')}>
                                <TagMark tag={tags[0]} className={cn(open && 'ring-1 ring-primary-foreground')} />
                                <span className="truncate">{tags[0].name}</span>
                                {tags.length > 1 && <span className="tabular-nums">+{tags.length - 1}</span>}
                              </span>
                            )}
                          </span>
                          <span className="flex min-w-0 items-center gap-2 text-xs">
                            <span className={cn('min-w-0 flex-1 truncate tabular-nums', quiet)}>{sub || '\u00a0'}</span>
                            {igState && igState !== 'none' && (
                              <span
                                data-testid="contact-instagram-status"
                                className={cn('shrink-0', open ? quiet : igState === 'subscribed' ? 'text-emerald-700 dark:text-emerald-300' : 'text-muted-foreground')}
                              >
                                {tcs('instagram')}: {igState === 'subscribed' ? tcs('subscribed') : tcs('unsubscribed')}
                              </span>
                            )}
                          </span>
                        </span>
                      </Link>
                      <span className="flex shrink-0 items-center">
                        <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={cn(
                      'transition-opacity duration-150 focus-visible:opacity-100 data-popup-open:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100',
                      open ? 'text-primary-foreground hover:bg-primary-foreground/20 hover:text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
                    )}
                    aria-label={t('rowActions', { name: label })}
                  />
                    }
                  >
                    <MoreHorizontal className="size-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    className="bg-popover border-border"
                  >
                    <DropdownMenuItem onClick={() => openContactById(contact.id)}>
                  <UserRound className="size-4" />
                  {tr('row.open')}
                    </DropdownMenuItem>
                    <MessageMenuItem contactId={contact.id} />
                    <DropdownMenuItem
                  onClick={() => openEditForm(contact)}
                    >
                  <Pencil className="size-4" />
                  {t('editAction')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator className="bg-border" />
                    {archiveOn && canEdit && (
                      <DropdownMenuItem onClick={() => void setArchived(contact, !contact.archived_at)}>
                        {contact.archived_at ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
                        {contact.archived_at ? tArchive('restore') : tArchive('archive')}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                  variant="destructive"
                  onClick={() => confirmDelete(contact)}
                    >
                  <Trash2 className="size-4" />
                  {t('deleteAction')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {!loading && !loadError && totalCount > 0 && (
            <div data-tuck="bottom" className="shrink-0">
            <TablePagination
              className="shrink-0 border-t border-border"
              compact={!tableMode}
              page={page}
              totalPages={totalPages}
              onPageChange={setPage}
              summary={t('showingPagination', {
                start: page * PAGE_SIZE + 1,
                end: Math.min((page + 1) * PAGE_SIZE, totalCount),
                total: totalCount
              })}
              labels={{
                nav: t('paginationLabel'),
                previous: t('previousPage'),
                next: t('nextPage'),
                page: (n) => t('goToPage', { page: n }),
              }}
            />
            </div>
          )}
        </section>

        {/* The open contact, beside the list (xl and up; below that a row opens the full page). */}
        {isWide && !tableMode && (
          <div className="slim-scroll bg-card min-h-0 min-w-0 flex-1 overflow-y-auto" data-contact-detail>
            {selectedId ? (
              <ContactProfile key={selectedId} contactId={selectedId} embedded shopStats={shopStats} onChanged={() => void fetchContacts({ quiet: true })} />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                <span className="bg-muted flex size-14 items-center justify-center rounded-2xl">
                  <UserRound className="text-muted-foreground size-6" aria-hidden />
                </span>
                <p className="text-sm font-semibold text-foreground">{tr('selectContact')}</p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Contact Form Dialog */}
      <ContactForm
        open={formOpen}
        onOpenChange={setFormOpen}
        contact={editContact}
        contactTags={editContactTags}
        onSaved={() => {
          fetchContacts();
          fetchTags();
        }}
        onViewExisting={(id) => {
          setFormOpen(false);
          router.push(`/contacts/${id}`);
        }}
      />

      {/* Import Modal */}
      <ImportModal
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={() => { void fetchContacts(); if (audienceTools) void loadLists(); }}
      />

      <SegmentBuilderDialog
        open={builderOpen}
        onOpenChange={setBuilderOpen}
        segment={editingSegment}
        rfmOn={rfmReady}
        toolsOn={audienceTools}
        initialConditions={segmentPrefill ?? undefined}
        tags={allTags}
        lists={lists}
        campaigns={campaigns}
        customFields={customFields.map((f) => ({ id: f.id, field_name: f.field_name, field_type: f.field_type, user_id: '', account_id: '', created_at: f.created_at }))}
        onSaved={(saved) => {
          loadSegments();
          // A segment saved from the filters in use now holds them: show it on its own.
          if (segmentPrefill) clearFilters();
          setSegmentPrefill(null);
          if (saved.id === segmentId) fetchContacts();
          else selectSegment(saved.id);
        }}
      />

      {/* New static list */}
      <NewListDialog
        open={newListOpen}
        onOpenChange={setNewListOpen}
        onCreated={async (list) => {
          await loadLists();
          selectList(list.id);
        }}
      />

      {/* Delete Confirmation */}
      <Dialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{t('deleteContactTitle')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {t('deleteContactDesc', { name: safeName(deleteTarget?.name) || deleteTarget?.phone || '' })}
            </DialogDescription>
            {canEditSettings && <p className="text-xs text-muted-foreground">{t('eraseHint')}</p>}
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setDeleteConfirmOpen(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            {canEditSettings && (
              <Button variant="outline" onClick={handleErase} disabled={deleting} className="border-destructive text-destructive">
                {t('eraseBtn')}
              </Button>
            )}
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={deleting}
            >
              {deleting && <Loader2 className="size-4 animate-spin" />}
              {t('deleteBtn')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Set a custom field on the selection (checked against the field's type) */}
      <Dialog open={setFieldOpen} onOpenChange={setSetFieldOpen}>
        <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-sm" data-support-area="contacts.bulk-actions.set-field">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{tb('setField')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {tb('confirm', { count: selectionCount })}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="bulk-field" className="text-muted-foreground">{tb('field')}</Label>
              <OptionSelect
                id="bulk-field"
                value={bulkFieldId}
                onValueChange={(v) => {
                  setBulkFieldId(v);
                  setBulkFieldValue('');
                }}
                className="h-9"
                options={[{ value: '', label: tb('chooseField') }, ...customFields.map((f) => ({ value: f.id, label: f.field_name }))]}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bulk-field-value" className="text-muted-foreground">{tb('value')}</Label>
              <CustomFieldInput
                id="bulk-field-value"
                type={bulkField?.field_type ?? 'text'}
                choices={bulkField?.choices ?? []}
                value={bulkFieldValue}
                onChange={setBulkFieldValue}
                disabled={!bulkField}
              />
            </div>
          </div>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setSetFieldOpen(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              disabled={listBusy || !bulkFieldId || !bulkFieldValue.trim()}
              onClick={async () => {
                const ok = await runStage5Bulk({ type: 'set_field', fieldId: bulkFieldId, value: bulkFieldValue.trim() }, true);
                if (ok) setSetFieldOpen(false);
              }}
            >
              {listBusy && <Loader2 className="size-4 animate-spin" />}
              {tb('apply')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <BulkSequenceDialog request={bulkSequence} focusAfter={listRef} onClose={() => setBulkSequence(null)}
        onDone={() => { setBulkSequence(null); setSelected(new Set()); setAllMatching(false); }}
        onStale={() => { setBulkSequence(null); fetchContacts(); }} />

      {/* Bulk Delete Confirmation */}
      <ConfirmDialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen} destructive title={t('deleteBulkTitle')}
        body={t('deleteBulkDesc', { count: selectionCount })} confirmLabel={t('deleteBtn')} onConfirm={handleBulkDelete} />
    </div>
  );
}
