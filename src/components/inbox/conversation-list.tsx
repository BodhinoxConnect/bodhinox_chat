'use client';

import './inbox.css';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { WindowRing, WindowStrip, WINDOW_TEXT, rowWindow } from './session-rail';
import { PIN_LIMIT, usePinnedChats, usePinnedConversations } from './pinned-chats';
import { useStripMode } from './strip-mode';
import { createPortal } from 'react-dom';
import { useHeaderSlot } from '@/components/layout/header-slot';
import { useMatchMedia } from '@/hooks/use-match-media';
import type { ConsentFilter } from '@/lib/contacts/consent-view';
import { contactHandle } from '@/lib/whatsapp/wa-identity';

import { useRouter, useSearchParams } from 'next/navigation';
import { allViewInUse, inboxPath, inScope, type InboxScope } from '@/lib/inbox/inbox-scope';
import {
  filtersInScope,
  MAX_SAVED_FILTER_NAME,
  sameInboxFilters,
  savedViewChannel,
  viewsForScope,
  type SavedFilter,
} from '@/lib/inbox/saved-filters';
import {
  labelFilter,
  labelOfFilter,
  listOrder,
  listQueryParams,
  listSession,
  parseInboxFilter,
  type InboxFilter,
  type InboxListQuery,
  isArchived,
  type ListChannel,
} from '@/lib/inbox/inbox-filters';
import { FormattedText, WhatsAppFormatting } from '@/components/inbox/chat-tools/formatted-text';
import { SortMenu, useListSort } from '@/components/inbox/chat-tools/list-sort';
import { useMyTeamMembers } from '@/components/inbox/use-my-team';
import { useAgentFilter } from '@/components/inbox/use-agent-filter';
import type { InboxFolders } from '@/components/inbox/use-inbox-folders';
import { AdFreeWindowChip } from '@/components/inbox/ad-referral-badge';
import { LabelDot, LABEL_DOT_CLASS } from '@/components/inbox/label-picker';
import { closeResultOf, PLAIN_CLOSING, type ChatClosing, type CloseResult } from '@/components/inbox/close-reason-dialog';
import { RailCreateDialog } from '@/components/inbox/rail-create-dialog';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { usePresence } from '@/hooks/use-presence';
import { PresenceDot } from '@/components/presence/presence-dot';
import { LABEL_COLORS } from '@/types';
import { InboxFolderBar, buildFolderEntries, isFolderValue } from '@/components/inbox/inbox-folder-bar';
import { InboxFolderRail, useRailCollapsed, type RailItem, type RailSection } from '@/components/inbox/inbox-folder-rail';
import type { ConversationLabel } from '@/lib/inbox/labels';
import {
  Fragment,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { createClient } from '@/lib/data/client';
import { INBOX_FULL_RELOAD_MS, nextSyncCursor, type ListOrder } from '@/lib/inbox/conversations';
import { TAG_COLOURS, TAG_NAME_MAX, TAGS_CHANGED } from '@/components/inbox/new-tag-form';
import type { SessionFilter } from '@/lib/inbox/session';
import {
  BulkRequestError,
  fetchListChanges,
  fetchListPage,
  postBulkAction,
  type BulkAction,
  type InboxListCounts,
  type InboxFeatures,
} from '@/components/inbox/inbox-list-api';
import { DELETED_PREVIEW } from '@/lib/inbox/deleted-message';
import { HIDDEN_PREVIEW } from '@/lib/inbox/hidden-message';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from 'sonner';
import { useSessionClock } from '@/hooks/use-session-clock';
import { cn } from '@/lib/utils';
import { Bdi } from '@/components/ui/bdi';
import { safeName } from '@/lib/ui/bidi';
import Link from 'next/link';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { CHANNELS_SETTINGS_PATH } from '@/lib/channels/routes';
import type { Conversation, Tag } from '@/types';
import { authFetch } from '@/lib/auth/client';
import { splitSnippet } from '@/lib/inbox/search-snippet';
import { useMissedCallConversations } from '@/components/calls/call-history/use-missed-call-conversations';
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';
import {
  Search,
  SquarePen,
  Bell,
  Check,
  RotateCcw,
  UserPlus,
  Mail,
  MailOpen,
  MailWarning,
  SlidersHorizontal,
  ListChecks,
  Activity,
  X,
  Bot,
  Clock,
  AlertTriangle,
  Megaphone,
  ShieldAlert,
  Star,
  Pin,
  PinOff,
  UserRound,
  Tag as TagIcon,
  Building2,
  History,
  Phone,
  PhoneMissed,
  ShieldCheck,
  BellOff,
  CheckCheck,
  AtSign,
  Flag,
  Bookmark,
  ChevronDown,
  MessagesSquare,
  CircleCheck,
  Inbox as InboxIcon,
  TextSearch,
  UserX,
  Users,
  Hash,
  Layers,
  LayoutList,
  SquarePlus,
  Hourglass,
  TriangleAlert,
  Zap,
  Eye,
  Archive,
  ArchiveRestore,
  Ban,
} from 'lucide-react';
import { InboxFilterPicker, type FilterCategory } from '@/components/inbox/inbox-filter-picker';
import { ContactPhoto } from '@/components/inbox/contact-photo';
import { NO_FILTERS_V2, listFilterCategories, listFilterChips, useListFilterChoices, type ListFiltersV2 } from '@/components/inbox/list-filters-v2';
import { format } from 'date-fns';

/** The row's last-message time, short like a phone's chat list: now, 5m, 7h, 3d, then the date. */
export function shortAgo(at: Date, now: Date = new Date()): string {
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 7 * 1440) return `${Math.floor(minutes / 1440)}d`;
  return format(at, 'd MMM');
}
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  LIFECYCLE_STATES,
  compactDuration,
  firstResponseSla,
  lifecycleOf,
  type FirstResponseSla,
} from '@/lib/inbox/lifecycle-view';
import type { ConversationLifecycleState } from '@/types';
import {
  canSaveInboxView,
  groupedViews,
  SavedFiltersMenu,
  useSavedFilters,
  ViewMark,
  type InboxFilters,
} from '@/components/inbox/saved-filters/saved-filters-menu';
import { ViewDialog } from '@/components/inbox/saved-filters/view-dialog';
import { ArrangeInboxDialog } from '@/components/inbox/arrange-inbox-dialog';
import { inboxStart, useInboxLayout } from '@/components/inbox/use-inbox-layout';
import { useOpenCounts } from '@/components/inbox/use-open-counts';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { conversationChannel } from '@/components/inbox/channel-badge';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import type { ConversationChannel } from '@/types';
import {
  ConversationNumberBadge,
  inboxFilterNumbers,
  NO_NUMBER,
} from '@/components/settings/numbers/conversation-number';
import { numberOptionLabel } from '@/components/settings/numbers/number-select';
import {
  useWhatsAppNumbers,
  type WhatsAppNumberDto,
} from '@/components/settings/numbers/use-whatsapp-numbers';
import {
  accountOptionLabel,
  ConversationAccountBadge,
  inboxFilterAccounts,
  NO_ACCOUNT,
} from '@/components/instagram/conversation-account';
import { useInstagramAccounts, type InstagramAccountOption } from '@/components/instagram/use-instagram-accounts';
import { useMessengerPages, type MessengerPageOption } from '@/components/messenger/use-messenger-pages';
import { readAccountFilter, withoutStaleIds, writeAccountFilter } from '@/components/inbox/account-filter-storage';

interface ConversationListProps {
  /** v1.1-f (INBOX_COLLISION_ENABLED): chats another member has open now. Absent while the switch is off. */
  busyIds?: ReadonlySet<string>;
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  /** The loaded rows, in list order: the server filtered and paged them (GET /api/inbox/conversations). */
  conversations: Conversation[];
  /** The first page of the current filter: replaces the loaded rows. */
  onConversationsLoaded: (conversations: Conversation[]) => void;
  /** A further page (infinite scroll): added below the loaded rows. */
  onConversationsAppended: (conversations: Conversation[]) => void;
  /**
   * A resync between full reloads: rows changed since the last sync that
   * match the filter (replace or add), and ids that no longer match (drop).
   */
  onConversationsChanged: (changes: { conversations: Conversation[]; removedIds: string[] }) => void;
  /**
   * The list's current query (URL parameters), order and whether more pages
   * remain, so realtime updates can be checked against the same filter.
   */
  onListState?: (state: { params: string; order: ListOrder; hasMore: boolean }) => void;
  /** The optional inbox parts that are switched on (the first page reports them); null when none is. */
  features?: InboxFeatures | null;
  onFeatures?: (features: InboxFeatures | null) => void;
  /** A04 (229): closes with a reason where the workspace asks for one. */
  closing?: ChatClosing;
  /** Ticking rows and the bulk actions (agents and above). */
  canBulk?: boolean;
  /**
   * Increment to force the fetch effect below to refire. The parent
   * bumps this on realtime reconnect / tab visibility → visible so the
   * list catches up on any events sent while the WS was disconnected
   * or the tab was throttled. Optional so existing callers keep working.
   */
  resyncToken?: number;
  /** Extra control in the list header (the page puts message search here). */
  headerAction?: ReactNode;
  /** Opens message search (the header's search box offers it), seeded with what was typed. */
  onSearchMessages?: (query: string) => void;
  /** Opens the New message dialog (list header and empty list). */
  onNewMessage?: () => void;
  /** A row's right-click (or Shift+F10) menu action. */
  onRowAction?: (conversation: Conversation, action: RowAction) => void;
  /** A03 (205): chats open in tabs here (wide screens). */
  chatTabs?: boolean;
  /** A03 (205): opens the window of the keyboard shortcuts. */
  onShortcuts?: () => void;
  /**
   * The inbox this list is in. A channel inbox loads only its channel's
   * conversations and has no channel filter; the All view loads every
   * channel and offers the channel filter. The number filter is WhatsApp's.
   */
  channel?: InboxScope;
  /**
   * Stage 5 folders: Mine, Favourites, Reminders and one per label, with the
   * data they read. Without it the folders are not offered.
   */
  folders?: InboxFolders;
  /** Desktop (xl+): where the folder rail renders, left of the list. */
  railSlot?: HTMLElement | null;
  /** Desktop (lg+): where the toolbar renders, across the list and the chat. */
  toolbarSlot?: HTMLElement | null;
  /** A01: the chat tools of the list; absent while their switch is off, and the list is then as without them. */
  tools?: ListTools;
}

/** A01 (INBOX_CHAT_TOOLS_ENABLED): sort menu, mute, unread for me, starred messages and formatted previews. */
export interface ListTools {
  /** The chats this member muted. */
  mutedIds: ReadonlySet<string>;
  /** After a bulk mute or unmute. */
  onBulkMuted: () => void;
  onOpenStarred: () => void;
}

/** What a row's context menu can do. */
export type RowAction = 'read' | 'unread' | 'assign-me' | 'close' | 'reopen' | 'archive' | 'unarchive' | 'mute' | 'unmute' | 'unread-for-me'
  // A03 (205): the preview, and a tab above the thread.
  | 'preview' | 'open-tab';
/** The row menu's actions: the server ones above, plus pinning (kept in this browser). */
type RowMenuAction = RowAction | 'pin' | 'unpin';

/** A03: an address with one of these was a link to something, so the inbox does not open on the member's own start. */
const LINK_PARAMS = ['c', 'm', 'filter', 'agent', 'compose'];

/** The most conversations one "Select all" action reaches (bulk-actions.ts MAX_BULK_CONVERSATIONS). */
const MAX_BULK = 5000;

/** Stages offered in the toolbar's Status menu. */
const TAB_VIEWS: readonly string[] = ['lifecycle-requesting', 'lifecycle-assigned'];
/** Views the toolbar shows itself (Status menu and Unread), so they need no chip. */
const TOOLBAR_VIEWS: readonly string[] = ['all', 'open', 'closed', 'unread', 'waiting', 'expiring-soon', 'favourites', 'failed', 'spam', 'from-ads', 'archived', 'blocked', ...TAB_VIEWS];

export function ConversationList({
  busyIds,
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  onConversationsChanged,
  resyncToken = 0,
  headerAction,
  onSearchMessages,
  channel: scope = 'all',
  folders,
  railSlot = null,
  toolbarSlot = null,
  onNewMessage,
  onRowAction,
  chatTabs = false,
  onShortcuts,
  onConversationsAppended,
  onListState,
  features = null,
  closing = PLAIN_CLOSING,
  onFeatures,
  canBulk = false,
  tools,
}: ConversationListProps) {
  const t = useTranslations('Inbox.conversationList');
  const tFolders = useTranslations('Inbox.folders');
  const tSaved = useTranslations('Inbox.savedFilters');
  const tl = useTranslations('InboxLifecycle');
  const tn = useTranslations('whatsappNumbers');
  const tci = useTranslations('Inbox.channelInbox');
  // WhatsApp calls (v2.0-d): the mark on chats with an unreturned missed call, and the link to the call history.
  const tCalls = useTranslations('Calls');
  const tResolve = useTranslations('InboxResolve');
  const tTools = useTranslations('ChatTools');
  const listSort = useListSort(tools !== undefined);
  const sort = listSort.sort;
  const missedCalls = useMissedCallConversations(scope !== 'instagram');
  // With two or more numbers each WhatsApp row names its number and a filter
  // appears; Instagram conversations have no number, so the Instagram inbox has neither.
  const { numbers } = useWhatsAppNumbers();
  const multiNumber = scope !== 'instagram' && numbers.length > 1;
  // The number and Instagram account filters are remembered per inbox (account-filter-storage.ts).
  // The list renders only in the browser (useSearchParams under Suspense), so the stored value is read at once.
  const [storedFilter] = useState(() => readAccountFilter(scope));
  const [numberFilter, setNumberFilter] = useState<string | null>(storedFilter.numberId);
  // The same for Instagram: with two or more accounts each Instagram row names its account and a filter appears.
  const tAccount = useTranslations('Instagram.accountPicker');
  const igAccounts = useInstagramAccounts();
  const multiAccount = scope !== 'whatsapp' && igAccounts.length > 1;
  const [accountFilter, setAccountFilter] = useState<string | null>(storedFilter.instagramAccountId);
  // Channel filter: only the All view lists more than one channel.
  const tc = useTranslations('Inbox.channel');
  const allChannels = scope === 'all';
  // Connected channels: the channel picker shows only with two, and a channel that needs
  // attention (a lost connection) but is not listed in this inbox is flagged in the header until it is fixed.
  const { data: workspaceChannels } = useWorkspaceChannels();
  const channelKinds = ['whatsapp', 'instagram'] as const;
  const connectedChannels = channelKinds.filter((kind) => workspaceChannels?.channels[kind]?.enabled);
  const attentionChannels = channelKinds.filter(
    (kind) => workspaceChannels?.channels[kind]?.enabled && workspaceChannels.channels[kind].state === 'attention'
      // This inbox's own channels have the banner under the header (inbox-view.tsx).
      && !allChannels && kind !== scope
  );
  const [channelFilter, setChannelFilter] = useState<ListChannel | null>(null);
  // Website chat (v1.2-w3): web chats are listed in the All view while the workspace has a widget.
  const webchatInUse = workspaceChannels?.webchat?.inUse === true;
  // Messenger (v2.3-f): the same, while a Page is or was connected. Two connected Pages or more: each row names its Page
  // and the channel menu and the Filter list them. A Page is always picked together with its channel.
  const messengerInUse = workspaceChannels?.messenger?.inUse === true;
  const tPage = useTranslations('Inbox.messenger');
  const messengerPages = useMessengerPages();
  const multiPage = allChannels && messengerPages.filter((p) => p.status !== 'disconnected').length > 1;
  const [pageFilter, setPageFilter] = useState<string | null>(null);
  const pickPage = (id: string) => { setChannelFilter('messenger'); setNumberFilter(null); setAccountFilter(null); setPageFilter(id); };
  const activeChannelFilter = allChannels ? channelFilter : null;
  const filterPages = useMemo(
    () => (multiPage ? inboxFilterAccounts(messengerPages, conversations, pageFilter) : NO_PAGES),
    [multiPage, messengerPages, conversations, pageFilter]
  );
  const activePage = activeChannelFilter === 'messenger' ? filterPages.find((p) => p.id === pageFilter) ?? null : null;
  // Disconnected numbers are offered only while listed conversations are on
  // them (history), marked "(disconnected)".
  const filterNumbers = useMemo(
    () => inboxFilterNumbers(numbers, conversations, numberFilter),
    [numbers, conversations, numberFilter]
  );
  // A filter on a number that is gone from the workspace falls back to all.
  const activeNumberFilter =
    multiNumber &&
    (numberFilter === NO_NUMBER || filterNumbers.some((n) => n.id === numberFilter))
      ? numberFilter
      : null;
  const numberFilterLabel =
    activeNumberFilter === null
      ? tn('picker.inboxFilter')
      : activeNumberFilter === NO_NUMBER
        ? tn('picker.noNumber')
        : numberOptionLabel(filterNumbers.find((n) => n.id === activeNumberFilter)!, tn);
  const filterAccounts = useMemo(
    () => inboxFilterAccounts(igAccounts, conversations, accountFilter),
    [igAccounts, conversations, accountFilter]
  );
  // A filter on an account that is gone from the workspace falls back to all.
  const activeAccountFilter =
    multiAccount && (accountFilter === NO_ACCOUNT || filterAccounts.some((a) => a.id === accountFilter))
      ? accountFilter
      : null;
  const accountFilterLabel =
    activeAccountFilter === null
      ? tAccount('inboxFilter')
      : activeAccountFilter === NO_ACCOUNT
        ? tAccount('noAccount')
        : accountOptionLabel(filterAccounts.find((a) => a.id === activeAccountFilter)!, tAccount);
  // Written on change; an id the loaded lists no longer have is dropped from storage.
  const numberIds = useMemo(() => numbers.map((n) => n.id), [numbers]);
  const accountIds = useMemo(() => igAccounts.map((a) => a.id), [igAccounts]);
  // Rows name their channel and number/account only while the workspace has more than one
  // connected to tell apart (disconnected ones stay in the filter for their history).
  const connectedNumbers = numbers.filter((n) => !n.removed).length;
  const connectedAccounts = igAccounts.filter((a) => a.status !== 'disconnected').length;
  const rowNumbers = multiNumber && connectedNumbers > 1 ? numbers : NO_NUMBERS;
  const rowAccounts = multiAccount && connectedAccounts > 1 ? igAccounts : NO_ACCOUNTS;
  useEffect(() => {
    writeAccountFilter(scope, withoutStaleIds({ numberId: numberFilter, instagramAccountId: accountFilter }, numberIds, accountIds));
  }, [scope, numberFilter, accountFilter, numberIds, accountIds]);

  // Members of the caller's teams; null when the caller is in no team.
  const myTeam = useMyTeamMembers();
  const ta = useTranslations('Inbox.agentFilter');
  const agentFilter = useAgentFilter();
  const setAgentFilter = agentFilter.setAgent;
  const agentName = (id: string) => agentFilter.members.find((m) => m.id === id)?.name || ta('anyAgent');
  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(
    () => [
      { label: t('filterAll'), value: 'all' },
      { label: t('filterUnread'), value: 'unread' },
      { label: t('filterWaiting'), value: 'waiting' },
      { label: t('filterUnassigned'), value: 'unassigned' },
      ...(myTeam ? [{ label: t('filterMyTeam'), value: 'my-team' as const }] : []),
      { label: t('filterExpiringSoon'), value: 'expiring-soon' },
      { label: t('filterOpen'), value: 'open' },
      { label: t('filterClosed'), value: 'closed' },
    ],
    [t, myTeam]
  );
  // Stage 5 folders, offered once the folder data is wired in.
  const FOLDER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(
    () =>
      folders
        ? [
            { label: tFolders('mine'), value: 'mine' },
            { label: tFolders('favourites'), value: 'favourites' },
            { label: tFolders('reminders'), value: 'reminders' },
            { label: tFolders('failed'), value: 'failed' },
          ]
        : [],
    [tFolders, folders]
  );
  const labels = folders?.labels;
  const LABEL_OPTIONS: { label: string; value: InboxFilter; labelInfo: ConversationLabel }[] = useMemo(
    () => (labels ?? []).map((label) => ({ label: label.name, value: labelFilter(label.id), labelInfo: label })),
    [labels]
  );
  const labelsById = useMemo(() => new Map((labels ?? []).map((label) => [label.id, label])), [labels]);
  const LIFECYCLE_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(
    () =>
      // Resolved is the Resolved status filter already: one word, one place.
      LIFECYCLE_STATES.filter((state) => state !== 'resolved').map((state) => ({
        label: tl(state),
        value: `lifecycle-${state}` as InboxFilter,
      })),
    [tl]
  );

  const [search, setSearch] = useState('');
  // The app-header row shows search as an icon until it is opened (or holds a query).
  const [headerSearchOpen, setHeaderSearchOpen] = useState(false);
  // The server filters by the search box; it waits until typing pauses.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 350);
    return () => clearTimeout(timer);
  }, [search]);
  // Matching words inside an older message, shown on the row (the server's inbox search).
  const [messageHits, setMessageHits] = useState<{ q: string; hits: Map<string, string> } | null>(null);
  useEffect(() => {
    const q = search.trim();
    if (q.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q, limit: '50' });
        if (scope !== 'all') params.set('channel', scope);
        const res = await authFetch(`/api/inbox/search?${params}`, { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { results?: { conversation_id: string; snippet: string }[] };
        const hits = new Map<string, string>();
        for (const hit of data.results ?? []) if (!hits.has(hit.conversation_id)) hits.set(hit.conversation_id, hit.snippet);
        if (!cancelled) setMessageHits({ q, hits });
      } catch {
        // The rows still match; only the marked words are missing.
      }
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, scope]);
  const searchHits = messageHits && messageHits.q === search.trim() ? messageHits.hits : null;
  const savedStore = useSavedFilters();
  // A03: how the member arranged the inbox (the standard one while the find tools are off).
  const tFind = useTranslations('FindTools');
  const inboxLayout = useInboxLayout();
  const findTools = inboxLayout.on;
  const [arrangeOpen, setArrangeOpen] = useState(false);
  /** The window of one saved view, or of a new one; null while closed. */
  const [viewWindow, setViewWindow] = useState<{ view: SavedFilter | null } | null>(null);
  const searchParams = useSearchParams();
  const router = useRouter();
  const filter = parseInboxFilter(searchParams.get('filter'));
  const selectFilter = (value: InboxFilter) => {
    if (value === filter) return;
    const params = new URLSearchParams(searchParams.toString());
    if (value === 'all') params.delete('filter');
    else params.set('filter', value);
    router.replace(`${inboxPath(scope)}${params.size ? `?${params}` : ''}`, {
      scroll: false,
    });
  };
  const [sessionFilter, setSessionFilter] = useState<SessionFilter>('all');
  const now = useSessionClock();
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  /** The query whose first page has answered: until it is the current one, an empty list is still loading. */
  const [settledKey, setSettledKey] = useState<string | null>(null);
  // Contact-based filters (issue #272). Tags use OR logic (a conversation
  // matches if its contact carries any selected tag), consistent with
  // Broadcast audience filtering. Company is an exact match on the field.
  const [tags, setTags] = useState<Tag[]>([]);
  // Bumped after the rail creates or deletes a tag, so the list reloads them.
  const [tagsVersion, setTagsVersion] = useState(0);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);
  // WhatsApp consent (opt-in / opt-out); not part of saved views.
  const [consentFilter, setConsentFilter] = useState<ConsentFilter>('any');
  const tConsent = useTranslations('Inbox.consent');
  // v3.0-b: last message dates, campaign, custom field and who replied last, only while the server has them on.
  const v2On = features?.filters_v2 === true;
  const [pickedV2, setPickedV2] = useState<ListFiltersV2>(NO_FILTERS_V2);
  const filtersV2 = v2On ? pickedV2 : NO_FILTERS_V2;
  const filterChoices = useListFilterChoices(v2On);
  const changeV2 = (next: Partial<ListFiltersV2>) => setPickedV2((now) => ({ ...now, ...next }));

  // The member's private saved views capture exactly these controls.
  const currentFilters: InboxFilters = useMemo(
    () => ({
      filter,
      session: sessionFilter,
      tagIds: selectedTagIds,
      company: selectedCompany,
      numberId: scope === 'instagram' ? null : numberFilter,
      // Only set when chosen, so views saved before the account filter compare equal.
      ...(scope !== 'whatsapp' && accountFilter !== null ? { instagramAccountId: accountFilter } : {}),
      search,
      channel: savedViewChannel(scope, activeChannelFilter, numberFilter, scope === 'whatsapp' ? null : accountFilter),
      // v3.0-b: only what is set, for the same reason.
      ...(filtersV2.lastFrom ? { lastFrom: filtersV2.lastFrom } : {}),
      ...(filtersV2.lastTo ? { lastTo: filtersV2.lastTo } : {}),
      ...(filtersV2.campaign ? { campaign: filtersV2.campaign } : {}),
      ...(filtersV2.customField ? { customField: filtersV2.customField } : {}),
      ...(filtersV2.lastReplyBy ? { lastReplyBy: filtersV2.lastReplyBy } : {}),
    }),
    [filter, sessionFilter, selectedTagIds, selectedCompany, numberFilter, accountFilter, search, scope, activeChannelFilter, filtersV2]
  );
  const activeView = viewsForScope(savedStore.allViews, scope).find((view) => sameInboxFilters(filtersInScope(view.filters, scope), currentFilters));
  // A saved view of one channel shows all its chats; a view with nothing picked is All chats itself.
  const inSavedView = activeView !== undefined && activeChannelFilter !== null;

  // Everything the list filters by, as the server query (inbox-filters.ts).
  const listQuery: InboxListQuery = useMemo(
    () => {
      const query: InboxListQuery = {
        scope,
        filter,
        channel: activeChannelFilter,
        numberId: activeNumberFilter,
        instagramAccountId: activeAccountFilter,
        ...(activePage ? { messengerPageId: activePage.id } : {}),
        agent: agentFilter.agent,
        tagIds: selectedTagIds,
        company: selectedCompany,
        consent: consentFilter,
        search: debouncedSearch,
        session: sessionFilter,
        ...filtersV2,
        ...(sort ? { sort } : {}),
      };
      return { ...query, session: listSession(query, inSavedView) };
    },
    [scope, filter, activeChannelFilter, activeNumberFilter, activeAccountFilter, activePage, agentFilter.agent, selectedTagIds, selectedCompany, consentFilter, debouncedSearch, sessionFilter, filtersV2, inSavedView, sort]
  );
  const queryKey = listQueryParams(listQuery).toString();
  const order: ListOrder = listOrder(listQuery);

  // Latest callbacks in refs, so the fetch effects run only when the query
  // (or a resync) changes, never because the parent re-rendered.
  const loadedRef = useRef(onConversationsLoaded);
  const appendedRef = useRef(onConversationsAppended);
  const changedRef = useRef(onConversationsChanged);
  const featuresRef = useRef(onFeatures);
  useEffect(() => {
    loadedRef.current = onConversationsLoaded;
    appendedRef.current = onConversationsAppended;
    changedRef.current = onConversationsChanged;
    featuresRef.current = onFeatures;
  });
  const [counts, setCounts] = useState<InboxListCounts | null>(null);
  const [companies, setCompanies] = useState<string[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  // Resync state: a resync reads only the rows changed since `cursor`; the
  // first page is reloaded at most every INBOX_FULL_RELOAD_MS (deleted rows,
  // contact edits) while only that page is loaded.
  const syncRef = useRef<{ key: string; cursor: string | null; fullAt: number; pages: number }>({ key: '', cursor: null, fullAt: 0, pages: 0 });

  useEffect(() => {
    onListState?.({ params: queryKey, order, hasMore: nextCursor !== null });
  }, [onListState, queryKey, order, nextCursor]);

  // The first page whenever the query changes (or a reload is asked for).
  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();
    fetchListPage(queryKey)
      .then((page) => {
        if (cancelled) return;
        syncRef.current = { key: queryKey, cursor: nextSyncCursor(page.conversations, null), fullAt: startedAt, pages: 1 };
        setLoadFailed(false);
        setNextCursor(page.nextCursor);
        if (page.counts) setCounts(page.counts);
        featuresRef.current?.(page.features ?? null);
        if (page.companies) setCompanies(page.companies);
        loadedRef.current(page.conversations);
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
        setSettledKey(queryKey);
      });
    return () => {
      cancelled = true;
    };
  }, [queryKey, reloadToken]);

  // A resync (realtime reconnect, tab shown, the server's periodic resync):
  // only the rows changed since the last sync, checked against the query.
  const lastResync = useRef(resyncToken);
  useEffect(() => {
    if (lastResync.current === resyncToken) return;
    lastResync.current = resyncToken;
    const sync = syncRef.current;
    if (sync.key !== queryKey) return;
    if (!sync.cursor || (sync.pages <= 1 && Date.now() - sync.fullAt >= INBOX_FULL_RELOAD_MS)) {
      setReloadToken((n) => n + 1);
      return;
    }
    let cancelled = false;
    fetchListChanges(queryKey, sync.cursor)
      .then((changes) => {
        if (cancelled || syncRef.current.key !== queryKey) return;
        if (changes.overflow) {
          setReloadToken((n) => n + 1);
          return;
        }
        syncRef.current = { ...syncRef.current, cursor: nextSyncCursor(changes.conversations, syncRef.current.cursor) };
        if (changes.counts) setCounts(changes.counts);
        changedRef.current({ conversations: changes.conversations, removedIds: changes.removedIds });
      })
      .catch(() => {
        // The next resync tries again.
      });
    return () => {
      cancelled = true;
    };
  }, [resyncToken, queryKey]);

  // The next page, when the end of the list scrolls into view.
  const loadMore = useCallback(() => {
    if (!nextCursor || loadingMore) return;
    const key = queryKey;
    // The cursor is still the last query's: the new one starts from its first page.
    if (settledKey !== key || syncRef.current.key !== key) return;
    setLoadingMore(true);
    fetchListPage(key, nextCursor)
      .then((page) => {
        if (syncRef.current.key !== key) return;
        syncRef.current = { ...syncRef.current, pages: syncRef.current.pages + 1 };
        setNextCursor(page.nextCursor);
        appendedRef.current(page.conversations);
      })
      .catch(() => {
        if (syncRef.current.key === key) toast.error(t('loadFailed'));
      })
      .finally(() => setLoadingMore(false));
  }, [nextCursor, loadingMore, queryKey, settledKey, t]);
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !nextCursor) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, { rootMargin: '400px 0px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMore, nextCursor]);

  // Tag definitions for the filter picker — loaded once so labels/colours
  // stay stable regardless of which conversations happen to be loaded.
  useEffect(() => {
    const db = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await db.from('tags').select('*').order('name');
      if (!cancelled && data) setTags(data as Tag[]);
    })();
    return () => {
      cancelled = true;
    };
  }, [tagsVersion]);
  useEffect(() => {
    const onChanged = () => setTagsVersion((v) => v + 1);
    window.addEventListener(TAGS_CHANGED, onChanged);
    return () => window.removeEventListener(TAGS_CHANGED, onChanged);
  }, []);

  // Create and delete labels and tags from the rail. Labels: agents create, owners and admins
  // delete (D3), through /api/inbox/labels. Tags: admins and above (the tags resource's write role).
  const { user, accountId, canSendMessages, canEditSettings } = useAuth();
  // v3.2-a: tags belong to contacts.
  const canManageTags = useCan('edit-settings', 'contacts');
  // Pinned chats lead the avatar strip; stored per member on the server (GET /api/inbox/pins).
  const pins = usePinnedChats(accountId, user?.id);
  const pinnedSet = useMemo(() => new Set(pins.ids), [pins.ids]);
  // Who the quick-chat strip shows after the pins: the member's own choice, saved on the server.
  const [stripMode, setStripMode] = useStripMode(accountId, user?.id);
  const confirm = useConfirm();
  const tLabels = useTranslations('Inbox.labels');
  const tTags = useTranslations('Settings.tagsAndFields');
  const tNewMessage = useTranslations('Inbox.newMessage');
  const [creating, setCreating] = useState<'label' | 'tag' | 'view' | null>(null);
  const createLabel = async (name: string, color: string, topic: boolean) => {
    const res = await authFetch('/api/inbox/labels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, color, ...(topic ? { is_topic: true } : {}) }),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as { code?: string } | null;
    if (!res?.ok) {
      toast.error(body?.code === 'name_taken' ? tLabels('nameTaken') : body?.code === 'limit' ? tLabels('limit') : tLabels('failed'));
      return false;
    }
    folders?.reloadLabels();
    return true;
  };
  const deleteLabel = async (id: string, name: string, value: InboxFilter) => {
    if (!(await confirm({ title: tLabels('confirmDelete', { name }), confirmLabel: tLabels('deleteAction'), destructive: true }))) return;
    const res = await authFetch(`/api/inbox/labels/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
    if (!res?.ok) {
      toast.error(tLabels('failed'));
      return;
    }
    if (filter === value) selectFilter('all');
    folders?.reloadLabels();
  };
  const createTag = async (name: string, color: string) => {
    if (!user || !accountId) return false;
    // account_id is mandatory on every account-scoped insert (NOT NULL + row rules, no default).
    const { error } = await createClient().from('tags').insert({ user_id: user.id, account_id: accountId, name, color });
    if (error) {
      toast.error(tTags('failedToCreateTag'));
      return false;
    }
    toast.success(tTags('tagCreated'));
    setTagsVersion((v) => v + 1);
    return true;
  };
  const deleteView = async (view: SavedFilter) => {
    if (!(await confirm({ title: tSaved('deleteTitle'), body: tSaved('deleteBody', { name: view.name }), confirmLabel: tSaved('deleteConfirm'), destructive: true }))) return;
    await savedStore.remove(view);
  };
  const deleteTag = async (tag: Tag) => {
    if (!(await confirm({ title: tTags('deleteConfirm', { name: tag.name }), confirmLabel: tLabels('deleteAction'), destructive: true }))) return;
    const { error } = await createClient().from('tags').delete().eq('id', tag.id);
    if (error) {
      toast.error(tTags('failedToDeleteTag'));
      return;
    }
    toast.success(tTags('tagDeleted'));
    setSelectedTagIds((ids) => ids.filter((id) => id !== tag.id));
    setTagsVersion((v) => v + 1);
  };

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  const folderContext = folders?.context;
  // The server filtered and ordered the rows; a channel inbox still shows only
  // its channel, whatever a realtime event put in the list.
  // One row per conversation, whichever merge (a page, a resync, realtime) listed it twice.
  const filtered = useMemo(() => {
    const seen = new Set<string>();
    return conversations.filter((c) => {
      if (seen.has(c.id) || (!allChannels && !inScope(scope, c))) return false;
      seen.add(c.id);
      return true;
    });
  }, [conversations, allChannels, scope]);

  // Channel tabs (the All inbox): how many chats each channel holds in the current view.
  const channelCounts: Record<'all' | ListChannel, number> = { webchat: 0, messenger: 0, ...(counts?.channels ?? { all: 0, whatsapp: 0, instagram: 0 }) };
  /** Every conversation the filter matches on the server (what "Select all" reaches). */
  const total = Math.max(counts?.total ?? 0, filtered.length);

  // Quick views above the list, each with how many of this inbox's chats it holds.
  const quickViews = useMemo(() => {
    const values: InboxFilter[] = ['all', 'open', 'unread', 'unassigned', ...(folders ? (['mine'] as const) : []), 'closed', 'lifecycle-requesting', 'lifecycle-assigned'];
    return values.map((value) => ({
      value,
      label: (FILTER_OPTIONS.find((o) => o.value === value) ?? FOLDER_OPTIONS.find((o) => o.value === value))?.label ?? value,
      count: value === 'all' ? counts?.activeWindow : counts?.views[value as keyof InboxListCounts['views']],
    }));
  }, [counts, folders, FILTER_OPTIONS, FOLDER_OPTIONS]);

  // I1: the folder row (All, Unassigned, Mine, Reminders, My team, one per label), each with its count.
  const folderEntries = useMemo(
    () =>
      buildFolderEntries({
        names: {
          all: tFolders('all'),
          unassigned: tFolders('unassigned'),
          mine: tFolders('mine'),
          reminders: tFolders('reminders'),
          myTeam: t('filterMyTeam'),
        },
        // All counts the chats it lists: the open windows, without History.
        views: counts ? { ...counts.views, all: counts.activeWindow } : undefined,
        hasFolders: Boolean(folders),
        reminders: folders?.reminders,
        // Hidden in the menu (A03): an open label then shows as a chip.
        labels: inboxLayout.hidden.has('labels') ? undefined : folders?.labels,
        links: folders?.links,
        hasTeam: Boolean(myTeam),
      }),
    [tFolders, t, counts, folders, myTeam, inboxLayout.hidden]
  );

  // History: every chat whose customer has not written for 24 hours, resolved or not (AiSensy's History).
  const inHistory = sessionFilter === 'expired' && filter === 'all';
  const historyCount = counts ? Math.max(0, counts.views.all - counts.activeWindow) : undefined;
  const activeWindowCount = counts?.activeWindow ?? 0;
  const sessionCounts = { expired: counts?.windows.expired ?? 0 };

  // ---------------------------------------------------------------- selection and bulk actions
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  /** "Select all N matching": the action goes to the server's filter, not the ticked ids. */
  const [allMatching, setAllMatching] = useState(false);
  /** Phones: the Select button turns taps into ticks. */
  const [selectMode, setSelectMode] = useState(false);
  const anchorRef = useRef<string | null>(null);
  const [selectionKey, setSelectionKey] = useState(queryKey);
  if (selectionKey !== queryKey) {
    // A new filter starts a new selection.
    setSelectionKey(queryKey);
    setSelected(new Set());
    setAllMatching(false);
  }
  const selecting = canBulk && (selectMode || selected.size > 0 || allMatching);
  const toggleSelected = useCallback((id: string, range: boolean) => {
    setAllMatching(false);
    setSelected((prev) => {
      const next = new Set(prev);
      const ids = filtered.map((c) => c.id);
      const from = anchorRef.current ? ids.indexOf(anchorRef.current) : -1;
      const to = ids.indexOf(id);
      if (range && from >= 0 && to >= 0) {
        for (const pick of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(pick);
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    anchorRef.current = id;
  }, [filtered]);
  const clearSelection = useCallback(() => {
    setSelected(new Set());
    setAllMatching(false);
    setSelectMode(false);
    anchorRef.current = null;
  }, []);
  const onBulkMuted = tools?.onBulkMuted;
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmAction, setConfirmAction] = useState<{ action: BulkAction; label: string } | null>(null);
  const selectedCount = allMatching ? total : selected.size;
  /** `onWindow`: just before the window for the closing reason opens. */
  const runBulk = useCallback(async (action: BulkAction, onWindow?: () => void) => {
    const save = async (reasonId: string | null): Promise<CloseResult> => {
      setBulkBusy(true);
      try {
        const result = await postBulkAction(action.type === 'resolve' && reasonId ? { ...action, close_reason_id: reasonId } : action, allMatching ? { query: queryKey } : { ids: [...selected] });
        toast.success(t('bulkDone', { count: result.changed }));
        if (result.refusedIds.length) toast.message(t('bulkRefused', { count: result.refusedIds.length }));
        if (action.type === 'label') folders?.reloadLabels();
        if (action.type === 'mute' || action.type === 'unmute') onBulkMuted?.();
        clearSelection();
        setReloadToken((n) => n + 1);
        return 'done';
      } catch (error) {
        const refused = closeResultOf(error instanceof BulkRequestError ? error.code : null);
        if (refused !== 'failed') {
          // Made required while the chats were being closed, part of them can be closed already.
          setReloadToken((n) => n + 1);
          return refused;
        }
        toast.error(error instanceof BulkRequestError && error.code === 'too_many'
          ? t('bulkTooMany', { max: MAX_BULK.toLocaleString() })
          : t('bulkFailed'));
        return 'failed';
      } finally {
        setBulkBusy(false);
      }
    };
    if (action.type === 'resolve') await closing.close({ count: selectedCount, back: '[data-bulk-resolve]', onWindow }, save);
    else await save(null);
  }, [allMatching, queryKey, selected, selectedCount, closing, t, folders, clearSelection, onBulkMuted]);
  // Every matching conversation, resolving and archiving ask first; a few ticked rows act at once. The window for the
  // closing reason can be cancelled, so ticked rows need no second question.
  const askBulk = (action: BulkAction, label: string) => {
    if (allMatching || (action.type === 'resolve' && !closing.asks) || action.type === 'archive') setConfirmAction({ action, label });
    else void runBulk(action);
  };
  const loadedIds = filtered.map((c) => c.id);
  const allLoadedSelected = allMatching || (loadedIds.length > 0 && loadedIds.every((id) => selected.has(id)));
  const toggleAllLoaded = () => {
    setAllMatching(false);
    setSelected(allLoadedSelected ? new Set() : new Set(loadedIds));
  };

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
    setSessionFilter('all');
    setNumberFilter(null);
    setAccountFilter(null);
    setPageFilter(null);
    setChannelFilter(null);
    setAgentFilter(null);
    setConsentFilter('any');
  }, [setAgentFilter]);

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  const activeFilter =
    FILTER_OPTIONS.find((o) => o.value === filter) ??
    FOLDER_OPTIONS.find((o) => o.value === filter) ??
    LABEL_OPTIONS.find((o) => o.value === filter) ??
    LIFECYCLE_OPTIONS.find((o) => o.value === filter) ??
    (labelOfFilter(filter) ? { label: tFolders('labels'), value: filter } : undefined);

  const applySavedFilters = (next: InboxFilters) => {
    setSessionFilter(next.session);
    setSelectedTagIds(next.tagIds);
    setSelectedCompany(next.company);
    setNumberFilter(next.numberId);
    setAccountFilter(next.instagramAccountId ?? null);
    // Saved views keep the channel, not the Page.
    setPageFilter(null);
    setSearch(next.search);
    setPickedV2(v2On
      ? { lastFrom: next.lastFrom ?? null, lastTo: next.lastTo ?? null, campaign: next.campaign ?? null, customField: next.customField ?? null, lastReplyBy: next.lastReplyBy ?? null }
      : NO_FILTERS_V2);
    if (allChannels) setChannelFilter(next.channel);
    selectFilter(next.filter);
  };

  // A03: what the inbox opens on, once each time it opens. A link, or anything picked meanwhile, wins.
  const [started, setStarted] = useState(() => LINK_PARAMS.some((name) => searchParams.has(name)));
  const starting = findTools && !started;
  // The All view of a workspace with one channel moves on to that channel's inbox, which opens on it instead.
  const movingOn = scope === 'all' && !allViewInUse(workspaceChannels) && workspaceChannels?.enabled.length === 1;
  const touched = LINK_PARAMS.some((name) => searchParams.has(name)) || search !== '' || sessionFilter !== 'all' || selectedTagIds.length > 0
    || channelFilter !== null || agentFilter.agent !== null;
  const startKnown = starting && !movingOn && (touched || (inboxLayout.ready && savedStore.loaded));
  const openStartRef = useRef(() => {});
  useEffect(() => {
    openStartRef.current = () => {
      const start = inboxStart(inboxLayout.layout, viewsForScope(savedStore.allViews, scope));
      if (start.kind === 'mine') selectFilter('mine');
      else if (start.kind === 'view') applySavedFilters(filtersInScope(start.view.filters, scope));
    };
  });
  useEffect(() => {
    if (!startKnown) return;
    setStarted(true);
    if (!touched) openStartRef.current();
  }, [startKnown, touched]);
  // Without an answer the inbox does not wait: all chats.
  useEffect(() => {
    if (!starting) return;
    const timer = setTimeout(() => setStarted(true), 4000);
    return () => clearTimeout(timer);
  }, [starting]);

  const chip =
    'bg-muted text-foreground hover:bg-muted/70 inline-flex h-7 pointer-coarse:h-11 shrink-0 items-center gap-1 rounded-full px-2.5 text-xs transition-colors duration-150';

  const viewCount = (value: InboxFilter) => quickViews.find((v) => v.value === value)?.count;

  // Everything that narrows the list besides the view, channel and sort: the "+ Filter" picker.
  const consentLabel = (value: ConsentFilter) =>
    value === 'any' ? tConsent('any') : tConsent(value === 'opted_in' ? 'optedIn' : value === 'opted_out' ? 'optedOut' : 'none');
  // Views that are not a folder or a status tab: one pick, shown as a removable chip.
  // The picker leaves out what the toolbar's Status menu and Unread toggle or a rail folder already offer:
  // one filter, one place. Whatever view is left (Unassigned without folders, My team) stays here.
  const viewOptions = [
    ...FILTER_OPTIONS.filter((opt) => !isFolderValue(folderEntries, opt.value)),
    ...FOLDER_OPTIONS.filter((opt) => !isFolderValue(folderEntries, opt.value)),
  ].filter((opt) => !TOOLBAR_VIEWS.includes(opt.value));
  // Wide screens show the rail, whose Tags section is the same list.
  const tagsInRail = useMatchMedia('(min-width: 1280px)') && railSlot !== null && !inboxLayout.hidden.has('tags');
  const filterCategories: FilterCategory[] = [
    ...(viewOptions.length > 0
      ? [
          {
            id: 'status',
            label: t('filterStatus'),
            icon: <ListChecks />,
            options: [
              { id: 'all', label: t('filterAll'), reset: true, selected: !viewOptions.some((opt) => opt.value === filter), onSelect: () => selectFilter('all') },
              ...viewOptions.map((opt) => ({
                id: opt.value,
                label: opt.label,
                hint: viewCount(opt.value)?.toString(),
                selected: filter === opt.value,
                onSelect: () => selectFilter(opt.value),
              })),
            ],
          },
        ]
      : []),
    {
      id: 'session',
      label: t('session'),
      icon: <Clock />,
      // "Active" is in the Status menu; the picker offers only the closed window.
      options: (['all', 'expired'] as const).map((value) => ({
        id: value,
        label: t(value === 'all' ? 'allSessions' : 'sessionExpired'),
        reset: value === 'all',
        hint: value === 'expired' ? String(sessionCounts.expired) : undefined,
        selected: sessionFilter === value,
        onSelect: () => setSessionFilter(value),
      })),
    },
    {
      id: 'lifecycle',
      label: t('lifecycle'),
      icon: <Activity />,
      options: LIFECYCLE_OPTIONS.map((opt) => ({
        id: opt.value,
        label: opt.label,
        selected: filter === opt.value,
        onSelect: () => selectFilter(filter === opt.value ? 'all' : opt.value),
      })),
    },
    {
      id: 'consent',
      label: tConsent('filter'),
      icon: <ShieldCheck />,
      options: (['any', 'opted_in', 'opted_out', 'none'] as const).map((value) => ({
        id: value,
        label: consentLabel(value),
        reset: value === 'any',
        selected: consentFilter === value,
        onSelect: () => setConsentFilter(value),
      })),
    },
    ...(agentFilter.members.length > 1
      ? [
          {
            id: 'agent',
            label: ta('agent'),
            icon: <UserRound />,
            options: [
              {
                id: 'any',
                label: ta('anyAgent'),
                reset: true,
                selected: agentFilter.agent === null,
                onSelect: () => agentFilter.setAgent(null),
              },
              ...(['assigned', 'handled'] as const).flatMap((mode) =>
                agentFilter.members.map((m) => ({
                  id: `${mode}-${m.id}`,
                  label: ta(mode === 'handled' ? 'handledBy' : 'assignedTo', { name: m.name || ta('anyAgent') }),
                  section: ta(mode === 'handled' ? 'sectionHandled' : 'sectionAssigned'),
                  selected: agentFilter.agent?.memberId === m.id && agentFilter.agent.mode === mode,
                  onSelect: () => agentFilter.setAgent({ memberId: m.id, mode }),
                }))
              ),
            ],
          },
        ]
      : []),
    ...(tags.length > 0 && !tagsInRail
      ? [
          {
            id: 'tags',
            label: t('tags'),
            icon: <TagIcon />,
            multi: true,
            options: tags.map((tag) => ({
              id: tag.id,
              label: tag.name,
              mark: <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: tag.color }} aria-hidden />,
              selected: selectedTagIds.includes(tag.id),
              onSelect: () => toggleTag(tag.id),
            })),
          },
        ]
      : []),
    ...(companies.length > 0
      ? [
          {
            id: 'company',
            label: t('company'),
            icon: <Building2 />,
            options: [
              { id: '', label: t('allCompanies'), reset: true, selected: selectedCompany === null, onSelect: () => setSelectedCompany(null) },
              ...companies.map((co) => ({
                id: co,
                label: co,
                selected: selectedCompany === co,
                onSelect: () => setSelectedCompany(co),
              })),
            ],
          },
        ]
      : []),
    ...(multiNumber
      ? [
          {
            id: 'number',
            label: tn('picker.inboxFilter'),
            icon: <Phone />,
            options: [
              { id: '', label: tn('picker.allNumbers'), reset: true, selected: activeNumberFilter === null, onSelect: () => setNumberFilter(null) },
              ...filterNumbers.map((n) => ({
                id: n.id,
                label: numberOptionLabel(n, tn),
                selected: activeNumberFilter === n.id,
                onSelect: () => setNumberFilter(n.id),
              })),
              {
                id: NO_NUMBER,
                label: tn('picker.noNumber'),
                selected: activeNumberFilter === NO_NUMBER,
                onSelect: () => setNumberFilter(NO_NUMBER),
              },
            ],
          },
        ]
      : []),
    ...(multiAccount
      ? [
          {
            id: 'igAccount',
            label: tAccount('inboxFilter'),
            icon: <AtSign />,
            options: [
              { id: '', label: tAccount('allAccounts'), reset: true, selected: activeAccountFilter === null, onSelect: () => setAccountFilter(null) },
              ...filterAccounts.map((a) => ({
                id: a.id,
                label: accountOptionLabel(a, tAccount),
                selected: activeAccountFilter === a.id,
                onSelect: () => setAccountFilter(a.id),
              })),
              // No "No account" choice: an Instagram conversation always has its account (conversations_channel_sender_check).
            ],
          },
        ]
      : []),
    ...(multiPage
      ? [
          {
            id: 'messengerPage',
            label: tPage('pageFilter'),
            icon: <Flag />,
            options: [
              { id: '', label: tPage('allPages'), reset: true, selected: activePage === null, onSelect: () => setPageFilter(null) },
              ...filterPages.map((p) => ({
                id: p.id,
                label: accountOptionLabel(p, tAccount),
                selected: activePage?.id === p.id,
                onSelect: () => pickPage(p.id),
              })),
            ],
          },
        ]
      : []),
    ...listFilterCategories({ on: v2On, value: filtersV2, choices: filterChoices, t, onChange: changeV2 }),
  ];
  const v2Chips = listFilterChips({ value: filtersV2, choices: filterChoices, t });
  // A view picked in the builder (not a folder or a toolbar status, which show their own state) and an expired-window pick.
  const viewPicked = !TOOLBAR_VIEWS.includes(filter) && !isFolderValue(folderEntries, filter);
  const expiredPicked = sessionFilter === 'expired' && !inHistory;
  const pickedCount =
    (viewPicked ? 1 : 0) +
    (expiredPicked ? 1 : 0) +
    selectedTagIds.length +
    (selectedCompany !== null ? 1 : 0) +
    (activeNumberFilter !== null ? 1 : 0) +
    (activeAccountFilter !== null ? 1 : 0) +
    (activePage ? 1 : 0) +
    (agentFilter.agent ? 1 : 0) +
    (consentFilter !== 'any' ? 1 : 0) +
    v2Chips.length;

  // Up / Down move through the list (not while typing, or with a menu or dialog open).
  const filteredRef = useRef<Conversation[]>([]);
  useEffect(() => {
    filteredRef.current = filtered;
  });
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      // Only from the list itself: elsewhere (the chat after a click, menus, fields) the arrows keep scrolling.
      if (!target?.closest('.studio-conversation-list')) return;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [role="dialog"], [role="tablist"]')) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      const rows = filteredRef.current;
      if (rows.length === 0) return;
      event.preventDefault();
      const index = rows.findIndex((c) => c.id === activeConversationId);
      const next = index < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
      if (index >= 0 && next === index) return;
      onSelect(rows[next]);
      requestAnimationFrame(() => {
        const row = listRef.current?.querySelector<HTMLElement>(`[data-conversation-id="${rows[next].id}"]`);
        row?.scrollIntoView({ block: 'nearest' });
        row?.focus({ preventScroll: true });
      });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [activeConversationId, onSelect]);

  const [rowMenu, setRowMenu] = useState<{ conversation: Conversation; x: number; y: number } | null>(null);
  // The pinned chats in pin order (newest pin first); one outside the loaded page is read on its own.
  const pinnedConversations = usePinnedConversations(pins.ids, conversations, scope);
  const remindersById = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of folders?.reminders ?? []) {
      if (r.kind !== 'reminder') continue;
      const prev = map.get(r.conversation_id);
      if (!prev || Date.parse(r.remind_at) < Date.parse(prev)) map.set(r.conversation_id, r.remind_at);
    }
    return map;
  }, [folders?.reminders]);

  // Desktop: the quick-chat avatars sit in the app header's middle; phones and tablets keep them in the list.
  const headerSlot = useHeaderSlot();
  const desktop = useMatchMedia('(min-width: 1024px)');
  const stripInHeader = desktop && headerSlot !== null;
  const windowStrip = (
    <WindowStrip
      conversations={filtered}
      pinned={pinnedConversations}
      now={now}
      activeConversationId={activeConversationId}
      onSelect={handleSelect}
      compact={stripInHeader}
      mode={stripMode}
      onModeChange={(mode) => {
        void setStripMode(mode).then((saved) => {
          if (!saved) toast.error(t('windowStripSaveFailed'));
        });
      }}
      userId={user?.id}
    />
  );

  const searchField = (className?: string, header = false) => (
    <div className={cn('relative min-w-0', className)}>
      <Search className="text-muted-foreground pointer-events-none absolute top-1/2 start-2.5 h-4 w-4 -translate-y-1/2" aria-hidden />
      <Input
        type="search"
        value={search}
        onChange={handleSearchChange}
        placeholder={t('searchPlaceholder')}
        aria-label={t('searchPlaceholder')}
        data-list-search
        autoFocus={header}
        onBlur={header ? () => { if (!search) setHeaderSearchOpen(false); } : undefined}
        onKeyDown={header ? (event) => { if (event.key === 'Escape' && !search) setHeaderSearchOpen(false); } : undefined}
        className="border-border bg-muted text-foreground placeholder-muted-foreground focus:border-primary/50 h-8 rounded-lg ps-8 text-[13px] pointer-coarse:h-11"
      />
    </div>
  );

  const pickedChips = (
    <>
      {viewPicked && (
        <button type="button" data-view-chip={filter} onClick={() => selectFilter('all')} className={chip}>
          <span className="max-w-32 truncate">{activeFilter?.label ?? t('views')}</span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
      {expiredPicked && (
        <button type="button" onClick={() => setSessionFilter('all')} className={chip}>
          <Clock className="h-3 w-3" aria-hidden />
          <span className="max-w-28 truncate">{t('sessionExpired')}</span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
      {agentFilter.agent && (
        <button type="button" data-agent-filter onClick={() => agentFilter.setAgent(null)} className={chip}>
          <span className="max-w-40 truncate">
            {ta(agentFilter.agent.mode === 'handled' ? 'handledBy' : 'assignedTo', { name: agentName(agentFilter.agent.memberId) })}
          </span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
      {selectedTagIds.map((id) => {
        const tag = tagsById.get(id);
        return (
          <button type="button" key={id} onClick={() => toggleTag(id)} className={chip}>
            <span className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: tag?.color ?? 'var(--muted-foreground)' }} />
            <span className="max-w-28 truncate">{tag?.name ?? t('tags')}</span>
            <X className="h-3 w-3" aria-hidden />
          </button>
        );
      })}
      {selectedCompany && (
        <button type="button" onClick={() => setSelectedCompany(null)} className={chip}>
          <span className="max-w-28 truncate">{selectedCompany}</span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
      {consentFilter !== 'any' && (
        <button type="button" onClick={() => setConsentFilter('any')} className={chip} data-consent-filter={consentFilter}>
          <ShieldCheck className="h-3 w-3" aria-hidden />
          <span className="max-w-28 truncate">{consentLabel(consentFilter)}</span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
      {activeNumberFilter !== null && (
        <button type="button" onClick={() => setNumberFilter(null)} className={chip}>
          <span className="max-w-28 truncate">{numberFilterLabel}</span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
      {activeAccountFilter !== null && (
        <button type="button" onClick={() => setAccountFilter(null)} className={chip}>
          <span className="max-w-28 truncate">{accountFilterLabel}</span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
      {activePage && (
        <button type="button" onClick={() => setPageFilter(null)} className={chip}>
          <span className="max-w-28 truncate"><Bdi>{accountOptionLabel(activePage, tAccount)}</Bdi></span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
      {v2Chips.map(({ id, icon: Icon, label, clear }) => (
        <button type="button" key={id} data-filter-chip={id} onClick={() => changeV2(clear)} className={chip}>
          <Icon className="h-3 w-3" aria-hidden />
          <span className="max-w-28 truncate"><Bdi>{label}</Bdi></span>
          <X className="h-3 w-3" aria-hidden />
        </button>
      ))}
    </>
  );
  // Only real chips, each with its own ×. The channel toggle and status tabs already show their own state.
  const hasPickedChips = pickedCount > 0;

  // The builder's footer: clear what it picked, or save every current filter as a private view.
  const clearPicked = () => {
    if (viewPicked) selectFilter('all');
    if (expiredPicked) setSessionFilter('all');
    setSelectedTagIds([]);
    setSelectedCompany(null);
    setNumberFilter(null);
    setAccountFilter(null);
    setPageFilter(null);
    setAgentFilter(null);
    setConsentFilter('any');
    setPickedV2(NO_FILTERS_V2);
  };
  const viewSave =
    savedStore.loaded && canSaveInboxView(savedStore.allViews, currentFilters, scope)
      ? {
          label: t('saveAsView'),
          placeholder: tSaved('namePlaceholder'),
          maxLength: MAX_SAVED_FILTER_NAME,
          onSaveNamed: (name: string) => savedStore.save(name, currentFilters),
        }
      : null;

  // ---------------------------------------------------------------- toolbar (ManyChat's one row)
  // Small outlined pills; a pill that narrows the list turns accent.
  const pill =
    'border-border text-foreground hover:bg-muted data-popup-open:bg-muted inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 pointer-coarse:h-11';
  const pillOn = 'bg-primary/10 text-primary hover:bg-primary/15 border-transparent';
  // Desktop (lg+): one toolbar row across the list and the chat. It is a size container:
  // below 56rem the Unread and channel pills drop their names to icons (kept for screen readers).
  const toolbarInSlot = desktop && toolbarSlot !== null;
  const pillLabel = toolbarInSlot ? 'sr-only @4xl:not-sr-only' : undefined;

  // The open-window queue (chats you can still answer for free). Requesting and Intervened are not offered:
  // Requesting is the rail's Unassigned, and the rail's Team covers who has a chat. Picking it again goes back to every chat.
  const stageOptions = [
    {
      key: 'active',
      label: t('tabActive'),
      count: activeWindowCount,
      on: sessionFilter === 'active',
      pick: () => {
        setSessionFilter(sessionFilter === 'active' ? 'all' : 'active');
        selectFilter('all');
      },
    },
  ];
  const stageOn = stageOptions.find((stage) => stage.on);
  // "All" here, not "All chats": the rail's first folder already says that.
  const statusChoices = (['open', 'closed', 'all'] as const).map((value) => ({
    value,
    label: t(value === 'open' ? 'statusOpen' : value === 'closed' ? 'statusClosed' : 'filterAll'),
    on: !stageOn && filter === value,
  }));
  // Views without a count of their own (the server counts only the rail's folders), so they live here.
  // Needs attention: waiting on your reply, the window closing soon, and sends that failed.
  const attentionViews = [
    { value: 'waiting' as const, label: t('filterWaiting') },
    { value: 'expiring-soon' as const, label: t('filterExpiringSoon') },
    ...(folders ? [{ value: 'failed' as const, label: tFolders('failed') }] : []),
  ];
  const favouriteViews = folders ? [{ value: 'favourites' as const, label: tFolders('favourites') }] : [];
  // spam-a: WhatsApp chats only, and only while the switch is on.
  const spamViews = features?.spam && scope !== 'instagram' ? [{ value: 'spam' as const, label: tFolders('spam') }] : [];
  // ie-d: chats that came from an ad; WhatsApp only, and only while the switch is on.
  const adViews = features?.ad_chats && scope !== 'instagram' ? [{ value: 'from-ads' as const, label: tFolders('fromAds') }] : [];
  // v3.0-a: resolved chats a member archived, on every channel, only while the switch is on.
  const archiveViews = features?.archive ? [{ value: 'archived' as const, label: tResolve('view') }] : [];
  // v3.0-b: chats whose contact is blocked in the app; they stay in the other views too.
  const blockedViews = v2On ? [{ value: 'blocked' as const, label: tFolders('blocked') }] : [];
  const moreViews = [...attentionViews, ...favouriteViews, ...adViews, ...spamViews, ...archiveViews, ...blockedViews];
  const moreViewOn = moreViews.find((view) => view.value === filter);
  const statusPicked = statusChoices.find((choice) => choice.on && choice.value !== 'all');
  // Nothing narrowed: the button names what it picks ("Status"), never the rail's "All chats".
  // A link can still open a lifecycle view (Analytics' handoffs opens Requesting): name it on the button.
  const linkedStage =
    filter === 'lifecycle-requesting' ? t('tabRequesting') : filter === 'lifecycle-assigned' ? t('tabIntervened') : null;
  const statusLabel = stageOn?.label ?? linkedStage ?? moreViewOn?.label ?? statusPicked?.label ?? t('filterStatus');
  const statusMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger
        data-status-menu
        title={t('filterStatus')}
        className={cn(pill, (stageOn || linkedStage || moreViewOn || statusPicked) && pillOn)}
      >
        <span className="max-w-32 truncate">{statusLabel}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-60">
        {/* Grouped under small headings; each choice has its icon, its count in a soft pill, and a check when on. */}
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('chats')}</DropdownMenuLabel>
          {statusChoices.map((choice) => (
            <DropdownMenuItem
              key={choice.value}
              data-status-choice={choice.value}
              onClick={() => {
                setSessionFilter('all');
                selectFilter(choice.value);
              }}
            >
              {choice.value === 'open' ? <InboxIcon /> : choice.value === 'closed' ? <CircleCheck /> : <Layers />}
              <span className="flex-1">{choice.label}</span>
              <StatusCount value={viewCount(choice.value)} />
              <Check className={cn('size-3.5', choice.on ? 'text-primary' : 'invisible')} strokeWidth={2.5} aria-hidden />
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('needsAttention')}</DropdownMenuLabel>
          {attentionViews.map((view) => (
            <DropdownMenuItem
              key={view.value}
              data-status-choice={view.value}
              onClick={() => {
                setSessionFilter('all');
                selectFilter(filter === view.value ? 'all' : view.value);
              }}
            >
              {view.value === 'waiting' ? <Clock /> : view.value === 'expiring-soon' ? <Hourglass /> : <TriangleAlert className="text-destructive" />}
              <span className="flex-1">{view.label}</span>
              <Check className={cn('size-3.5', filter === view.value ? 'text-primary' : 'invisible')} strokeWidth={2.5} aria-hidden />
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('moreViews')}</DropdownMenuLabel>
          {stageOptions.map((stage) => (
            <DropdownMenuItem key={stage.key} data-stage={stage.key} onClick={stage.pick}>
              <Zap />
              <span className="flex-1">{stage.label}</span>
              <StatusCount value={stage.count ?? 0} />
              <Check className={cn('size-3.5', stage.on ? 'text-primary' : 'invisible')} strokeWidth={2.5} aria-hidden />
            </DropdownMenuItem>
          ))}
          {[...favouriteViews, ...adViews, ...spamViews, ...archiveViews, ...blockedViews].map((view) => (
            <DropdownMenuItem
              key={view.value}
              data-status-choice={view.value}
              onClick={() => {
                setSessionFilter('all');
                selectFilter(filter === view.value ? 'all' : view.value);
              }}
            >
              {view.value === 'spam' ? <ShieldAlert /> : view.value === 'from-ads' ? <Megaphone /> : view.value === 'archived' ? <Archive /> : view.value === 'blocked' ? <Ban /> : <Star />}
              <span className="flex-1">{view.label}</span>
              {view.value === 'spam' && <StatusCount value={counts?.spam ?? 0} />}
              <Check className={cn('size-3.5', filter === view.value ? 'text-primary' : 'invisible')} strokeWidth={2.5} aria-hidden />
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const unreadOn = filter === 'unread';
  const unreadToggle = (
    <button
      type="button"
      aria-pressed={unreadOn}
      data-unread-toggle
      onClick={() => selectFilter(unreadOn ? 'all' : 'unread')}
      title={t('filterUnread')}
      className={cn(pill, unreadOn && pillOn)}
    >
      <Mail className="size-3.5 shrink-0" aria-hidden />
      {/* A narrow toolbar keeps the icon and count; the name stays for screen readers. */}
      <span className={pillLabel}>{t('filterUnread')}</span>
      {(counts?.views.unread ?? 0) > 0 && <span className="text-muted-foreground tabular-nums">{counts?.views.unread}</span>}
    </button>
  );

  // The All inbox lists both channels; a channel inbox has nothing to pick. Each channel lists its
  // WhatsApp numbers or Instagram accounts below it (when there is more than one): picking one
  // shows that channel and that number or account (the same filters the Filter picker sets).
  const pickChannel = (value: ListChannel | null) => {
    setChannelFilter(value);
    setNumberFilter(null);
    setAccountFilter(null);
    setPageFilter(null);
  };
  const pickNumber = (id: string) => { setChannelFilter('whatsapp'); setAccountFilter(null); setNumberFilter(id); };
  const pickAccount = (id: string) => { setChannelFilter('instagram'); setNumberFilter(null); setAccountFilter(id); };
  const channelSubs = (value: ListChannel) =>
    value === 'webchat' ? []
    : value === 'messenger' ? filterPages.map((p) => ({ id: p.id, label: accountOptionLabel(p, tAccount), on: activePage?.id === p.id, pick: () => pickPage(p.id) }))
    : value === 'whatsapp'
      ? multiNumber ? filterNumbers.map((n) => ({ id: n.id, label: numberOptionLabel(n, tn), on: activeNumberFilter === n.id, pick: () => pickNumber(n.id) })) : []
      : multiAccount ? filterAccounts.map((a) => ({ id: a.id, label: accountOptionLabel(a, tAccount), on: activeAccountFilter === a.id, pick: () => pickAccount(a.id) })) : [];
  const subPicked = activeChannelFilter === 'whatsapp' ? activeNumberFilter !== null && activeNumberFilter !== NO_NUMBER
    : activeChannelFilter === 'instagram' ? activeAccountFilter !== null && activeAccountFilter !== NO_ACCOUNT : activePage !== null;
  const channelMenuLabel = !activeChannelFilter ? tc('all')
    : activePage ? accountOptionLabel(activePage, tAccount)
    : subPicked ? (activeChannelFilter === 'whatsapp' ? numberFilterLabel : accountFilterLabel)
    : tc(activeChannelFilter);
  const channelMenu = allChannels && (connectedChannels.length + (webchatInUse ? 1 : 0) + (messengerInUse ? 1 : 0) !== 1 || !!activeChannelFilter) && (
    <DropdownMenu>
      <DropdownMenuTrigger data-channel-menu title={tc('filterLabel')} className={cn(pill, activeChannelFilter && pillOn)}>
        {activeChannelFilter ? (
          <ChannelDot channel={activeChannelFilter} />
        ) : (
          <MessagesSquare className={cn('size-3.5 shrink-0', toolbarInSlot ? '@4xl:hidden' : 'hidden')} aria-hidden />
        )}
        <span className={cn(pillLabel, 'max-w-40 truncate')}>{channelMenuLabel}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="border-border bg-popover w-64">
        {([null, 'whatsapp', 'instagram', ...(webchatInUse ? ['webchat'] as const : []), ...(messengerInUse ? ['messenger'] as const : [])] as const).map((value) => {
          const subs = value ? channelSubs(value) : [];
          const row = (
            <>
              {value ? <ChannelDot channel={value} /> : <span className="size-2 shrink-0" aria-hidden />}
              <span className="flex-1">{value ? tc(value) : tc('all')}</span>
              <span className="text-muted-foreground text-xs tabular-nums">{channelCounts[value ?? 'all']}</span>
            </>
          );
          const picked = activeChannelFilter === value;
          return (
            <Fragment key={value ?? 'all'}>
              {value && <DropdownMenuSeparator className="my-1" />}
              {value && subs.length > 0 ? (
                // A channel with several numbers / accounts: clicking it picks the whole channel, and
                // its side list (on hover or →) holds only the numbers or accounts.
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger data-channel-choice={value} onClick={() => pickChannel(value)} className="gap-2 text-sm">
                    {row}
                    <Check className={cn('size-3.5', picked && !subPicked ? 'text-primary' : 'invisible')} aria-hidden />
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-60 p-1.5">
                    {subs.map((sub) => (
                      <DropdownMenuItem key={sub.id} data-channel-account={sub.id} onClick={sub.pick} className="min-h-8 gap-2 text-[13px] font-normal">
                        <span className="min-w-0 flex-1 truncate">{sub.label}</span>
                        <Check className={cn('size-3.5', sub.on ? 'text-primary' : 'invisible')} aria-hidden />
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : (
                <DropdownMenuItem data-channel-choice={value ?? 'all'} onClick={() => pickChannel(value)} className="gap-2 text-sm">
                  {row}
                  <Check className={cn('size-3.5', picked && !subPicked ? 'text-primary' : 'invisible')} aria-hidden />
                </DropdownMenuItem>
              )}
            </Fragment>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // Select, the Apple way: a "Select" pill enters select mode. While selecting, the whole toolbar
  // becomes one bar: Select All / Deselect All on the left, the count in the middle, Done on the right.
  const selectAll = canBulk && !selecting && (
    <button
      type="button"
      data-select-mode
      onClick={() => setSelectMode(true)}
      aria-label={t('select')}
      title={t('select')}
      className={cn(pill, 'px-2')}
    >
      <CircleCheck className="size-4" aria-hidden />
      <span className={pillLabel}>{t('select')}</span>
    </button>
  );
  const selectBar = selecting && (
    // Kept to the list's width, so Select All and Done sit over the rows they act on.
    <div data-select-bar data-support-area="inbox.conversation-list.select-bar" className="animate-in fade-in grid h-12 w-full min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 px-3 duration-150 lg:max-w-72 xl:max-w-80 2xl:max-w-[340px]">
      <button
        type="button"
        data-select-all
        onClick={toggleAllLoaded}
        className="text-primary hover:text-primary/80 h-8 min-w-0 truncate justify-self-start text-start text-[14px] transition-colors pointer-coarse:h-11"
      >
        {allLoadedSelected && loadedIds.length > 0 ? t('deselectAll') : t('selectAllLoaded')}
      </button>
      <span data-select-count aria-live="polite" className="text-foreground truncate text-center text-[14px] font-semibold tabular-nums">
        {t('selectedCount', { count: selectedCount })}
      </span>
      <button
        type="button"
        onClick={clearSelection}
        data-select-done
        className="text-primary hover:text-primary/80 h-8 justify-self-end text-end text-[14px] font-semibold transition-colors pointer-coarse:h-11"
      >
        {t('done')}
      </button>
    </div>
  );

  const newMessageButton = (labelled: boolean) =>
    onNewMessage && (
      <button
        type="button"
        onClick={onNewMessage}
        aria-label={t('newMessage')}
        title={t('newMessage')}
        data-new-message
        className={cn(
          'bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg text-[13px] font-medium whitespace-nowrap transition-colors duration-150 pointer-coarse:h-11',
          // Labelled (the toolbar): the name shows once the row is 64rem wide, an icon below that.
          labelled ? 'w-8 pointer-coarse:w-11 @5xl:w-auto @5xl:px-3' : 'w-8 pointer-coarse:w-11'
        )}
      >
        <SquarePen className="h-4 w-4" aria-hidden />
        {labelled && <span className="hidden @5xl:inline">{t('newMessage')}</span>}
      </button>
    );

  // The saved view the current filters match, named in the Views icon's tooltip.
  const filterPicker = (
    <InboxFilterPicker
      categories={filterCategories}
      activeCount={pickedCount}
      onClear={clearPicked}
      save={viewSave}
      triggerClassName="shrink-0 rounded-lg pointer-coarse:h-11"
    />
  );
  // The member's saved views: the one place to save, apply or delete one (the rail lists existing views only).
  const viewsMenu = (
    <>
      <Tooltip>
        <TooltipTrigger delay={300} render={<span className="inline-flex shrink-0" />}>
          <SavedFiltersMenu current={currentFilters} onApply={applySavedFilters} scope={scope} store={savedStore} iconOnly onEditView={findTools ? (view) => setViewWindow({ view }) : undefined} />
        </TooltipTrigger>
        <TooltipContent side="bottom">{activeView ? `${tSaved('views')}: ${activeView.name}` : tSaved('views')}</TooltipContent>
      </Tooltip>
    </>
  );
  // The header row: message search sits in the search box.
  // Reset (ManyChat): shows while anything narrows the list, and puts every filter back at once:
  // folder, status and Unread, channel, number or account, the Filter picks and the search.
  const narrowed = filter !== 'all' || sessionFilter !== 'all' || hasPickedChips || !!activeChannelFilter || search.trim() !== '';
  const resetButton = narrowed && (
    <button
      type="button"
      data-filter-reset
      onClick={() => {
        setSearch('');
        clearContactFilters();
        selectFilter('all');
      }}
      className="text-muted-foreground hover:text-foreground hover:bg-muted inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-[13px] font-medium whitespace-nowrap transition-colors duration-150 pointer-coarse:h-11"
    >
      <RotateCcw className="size-3.5" aria-hidden />
      <span className={pillLabel}>{t('resetFilters')}</span>
    </button>
  );

  // The folder rail shows from xl up.
  const wide = useMatchMedia('(min-width: 1280px)');
  const railShown = wide && railSlot !== null;
  // Call history and Views sit in the folder rail; where there is no rail (phones), they are buttons among the pills.
  const callsOn = scope !== 'instagram' && callingPublicEnabled();
  const callsLink = callsOn && !railShown && (
    <Link
      href="/inbox/calls"
      aria-label={tCalls('history.headerLink')}
      title={tCalls('history.headerLink')}
      data-calls-link
      className={cn(pill, 'px-2')}
    >
      <Phone className="size-4" aria-hidden />
    </Link>
  );

  // A01: the order of the list, and the way to the starred messages where there is no rail.
  const sortMenu = sort && (
    <SortMenu
      sort={sort}
      className={pill}
      onClassName={pillOn}
      onPick={(next) => {
        void listSort.pick(next).then((saved) => {
          if (!saved) toast.error(tTools('list.sortFailed'));
        });
      }}
    />
  );
  const starredButton = tools && !railShown && (
    <button type="button" data-starred-messages onClick={tools.onOpenStarred} aria-label={tTools('starred')} title={tTools('starred')} className={cn(pill, 'justify-center px-2 pointer-coarse:min-w-11')}>
      <Star className="size-4" aria-hidden />
    </button>
  );

  // A03: "Arrange inbox" is at the foot of the rail; without a rail it is a button among the pills.
  const viewsShown = !railShown && !inboxLayout.hidden.has('views');
  const arrangeButton = findTools && !railShown && (
    <button type="button" data-arrange-open onClick={() => setArrangeOpen(true)} aria-label={tFind('arrange.title')} title={tFind('arrange.title')} className={cn(pill, 'justify-center px-2 pointer-coarse:min-w-11')}>
      <LayoutList className="size-4" aria-hidden />
    </button>
  );

  const headerPills = (
    <>
      {selectAll}
      {statusMenu}
      {unreadToggle}
      {channelMenu}
      {filterPicker}
      {sortMenu}
      {resetButton}
      {viewsShown && viewsMenu}
      {starredButton}
      {callsLink}
      {arrangeButton}
    </>
  );

  // `withReset`: the desktop row has room for Reset beside Filter; on a narrow screen the pill row
  // scrolls sideways, so there Reset is pinned at the row's right end instead (always in view).
  const pills = (withReset: boolean) => (
    <>
      {selectAll}
      {statusMenu}
      {unreadToggle}
      {channelMenu}
      {filterPicker}
      {sortMenu}
      {withReset && resetButton}
      {viewsShown && viewsMenu}
      {starredButton}
      {callsLink}
      {arrangeButton}
      {headerAction}
    </>
  );

  // Only the filters in use, each with its ×; the row shows only when there are some.
  const chipRow = hasPickedChips && (
    <div data-filter-chips data-support-area="inbox.conversation-list.filter-chips" className="flex min-w-0 items-center gap-1.5 overflow-x-auto [scrollbar-width:none]">
      {pickedChips}
    </div>
  );

  // Desktop: one row across the list and the chat, then the chips in use. Nothing overlaps or is cut:
  // the pills keep their size, the search box gives way first (down to 8rem), and below 56rem / 64rem
  // of row width the Unread, channel and New message buttons fold to icons (the @container queries).
  const toolbar = (
    <div data-inbox-toolbar data-support-area="inbox.conversation-list.toolbar" className="border-border bg-card @container flex flex-col border-b">
      {selectBar || (
        <div className="flex h-12 min-w-0 items-center gap-1.5 px-3">
          <div className="flex shrink-0 items-center gap-1.5">{pills(true)}</div>
          {searchField('ms-auto w-60 min-w-32 shrink')}
          {newMessageButton(true)}
        </div>
      )}
      {!selecting && chipRow && <div className="px-3 pb-2">{chipRow}</div>}
    </div>
  );

  // Desktop with the app header free: one row there holds the toolbar, the open-window
  // avatars (centred, scrolling when short of room) and search + New message. The row under
  // the header then shows only while selecting or with filter chips in use.
  const combinedHeader = toolbarInSlot && stripInHeader;
  const [railCollapsed, setRailCollapsed] = useRailCollapsed();
  const railOpen = railShown && !railCollapsed;
  // Each teammate's online / away / offline dot on the rail's Team list.
  const { getPresence } = usePresence(railOpen);
  const tPresence = useTranslations('Analytics.insights.team.presence');
  // Wide screens with the rail: the labels live in the rail, so the list's own head is one
  // always-visible search box (as in WhatsApp Web) and the header carries no search icon.
  const listSearch = combinedHeader && railShown;
  const pickedLabel = listSearch ? folderEntries.find((entry) => entry.color && entry.value === filter) : undefined;
  const headerBar = (
    <div data-inbox-header-bar data-support-area="inbox.conversation-list.header-bar" className="@container flex h-full w-full min-w-0 items-center gap-2 ps-2">
      <div className="flex shrink-0 items-center gap-1.5">{headerPills}</div>
      <div className="flex min-w-0 flex-1 justify-center">{windowStrip}</div>
      {attentionChannels.map((kind) => (
        <Link
          key={kind}
          href={CHANNELS_SETTINGS_PATH}
          data-channel-attention={kind}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-amber-500/12 px-2.5 text-[12px] font-semibold text-amber-800 transition-colors duration-150 hover:bg-amber-500/20 dark:text-amber-300"
        >
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
          <span className="hidden @5xl:inline">{t('channelAttention', { channel: tc(kind) })}</span>
          <span className="sr-only @5xl:hidden">{t('channelAttention', { channel: tc(kind) })}</span>
        </Link>
      ))}
      {listSearch ? null : headerSearchOpen || search ? (
        <div className="animate-in fade-in flex min-w-0 shrink items-center gap-1 duration-150">
          {searchField('w-52 min-w-32 shrink', true)}
          {/* One search: the same box can look inside messages instead of chat names. */}
          {onSearchMessages && (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onSearchMessages(search);
                setHeaderSearchOpen(false);
              }}
              title={t('searchInMessages')}
              data-search-messages
              className="text-primary hover:bg-primary/10 inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[12px] font-semibold whitespace-nowrap transition-colors duration-150"
            >
              <TextSearch className="size-3.5" aria-hidden />
              {t('searchInMessages')}
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setHeaderSearchOpen(true)}
          aria-label={t('searchPlaceholder')}
          title={t('searchPlaceholder')}
          data-header-search
          className="border-border text-foreground hover:bg-muted inline-flex size-8 shrink-0 items-center justify-center rounded-lg border transition-colors duration-150 focus-visible:outline-2"
        >
          <Search className="size-4" aria-hidden />
        </button>
      )}
      {newMessageButton(true)}
    </div>
  );
  const underHeader = (selectBar || (!selecting && chipRow)) && (
    <div data-inbox-toolbar data-support-area="inbox.conversation-list.toolbar" className="border-border bg-card flex flex-col border-b">
      {selectBar}
      {!selecting && chipRow && <div className="px-3 py-2">{chipRow}</div>}
    </div>
  );

  // ---------------------------------------------------------------- folder rail (xl+)
  const pickFolder = (value: InboxFilter) => {
    // Leaving History for a folder shows the whole folder, not only its old chats.
    if (value === 'all' || inHistory) setSessionFilter('all');
    selectFilter(value);
  };
  const pickHistory = () => {
    setSessionFilter('expired');
    selectFilter('all');
  };
  const folderItem = (value: InboxFilter, label: string, count?: number, icon?: RailItem['icon']): RailItem => ({
    key: value,
    label,
    count,
    icon,
    selected: filter === value,
    onPick: () => pickFolder(value),
  });
  const swatch = (color: string) => <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} aria-hidden />;
  const allSections: RailSection[] = [
    {
      key: 'folders',
      items: [
        { ...folderItem('all', t('statusAll'), counts?.activeWindow, InboxIcon), selected: filter === 'all' && sessionFilter === 'all' },
        { ...folderItem('unassigned', tFolders('unassigned'), counts?.views.unassigned, UserX), dot: (counts?.views.unassigned ?? 0) > 0 },
        ...(folders
          ? [
              folderItem('mine', t('assignedToMe'), counts?.views.mine, UserRound),
              folderItem('reminders', tFolders('reminders'), folderEntries.find((entry) => entry.value === 'reminders')?.count, Bell),
            ]
          : []),
        { key: 'history', label: tFolders('history'), count: historyCount, icon: History, title: tFolders('historyHint'), selected: inHistory, onPick: pickHistory },
        ...(callsOn ? [{ key: 'calls', label: tCalls('history.headerLink'), icon: Phone, selected: false, href: '/inbox/calls' }] : []),
        ...(tools ? [{ key: 'starred', label: tTools('starred'), icon: Star, selected: false, onPick: tools.onOpenStarred }] : []),
        // Waiting, Expiring soon, Favourites and Failed have no count here: they are in the Status menu.
        ...(myTeam ? [folderItem('my-team', t('filterMyTeam'), undefined, Users)] : []),
      ],
    },
    {
      key: 'labels',
      icon: TagIcon,
      tone: 'amber',
      title: tFolders('labels'),
      items: folderEntries
        .filter((entry) => entry.color)
        .map((entry) => {
          const id = labelOfFilter(entry.value);
          return {
            ...folderItem(entry.value, entry.label, entry.count),
            mark: <LabelDot color={entry.color!} />,
            onPick: () => pickFolder(filter === entry.value ? 'all' : entry.value),
            // Only owners and admins delete a label (decision D3); agents create and apply them.
            ...(canEditSettings && id
              ? { onDelete: () => void deleteLabel(id, entry.label, entry.value), deleteLabel: tLabels('deleteLabel', { name: entry.label }) }
              : {}),
          };
        }),
      ...(canSendMessages && folders ? { add: { label: tLabels('add'), onAdd: () => setCreating('label') } } : {}),
    },
    {
      key: 'tags',
      icon: Hash,
      tone: 'pink',
      title: t('tags'),
      // Coloured dots like Labels: folded until opened, so the two lists are not mistaken for each other.
      defaultFolded: true,
      items: tags.map((tag) => ({
        key: `tag-${tag.id}`,
        label: tag.name,
        mark: swatch(tag.color),
        selected: selectedTagIds.includes(tag.id),
        onPick: () => toggleTag(tag.id),
        ...(canManageTags ? { onDelete: () => void deleteTag(tag), deleteLabel: tTags('deleteAria', { name: tag.name }) } : {}),
      })),
      ...(canManageTags ? { add: { label: tTags('addTag'), onAdd: () => setCreating('tag') } } : {}),
    },
    {
      key: 'views',
      icon: Bookmark,
      tone: 'blue',
      title: t('views'),
      items: groupedViews(viewsForScope(savedStore.allViews, scope), savedStore.team, (key) => tFind(`views.${key}`)).flatMap((group) => group.views.map((view) => {
        const viewFilters = filtersInScope(view.filters, scope);
        return {
          key: `view-${view.id}`,
          label: view.name,
          title: tSaved('apply', { name: view.name }),
          group: group.title,
          mark: savedStore.team
            ? <ViewMark view={view} className="text-muted-foreground size-3.5 shrink-0" />
            : <Bookmark className="text-muted-foreground size-3.5 shrink-0" aria-hidden />,
          selected: sameInboxFilters(viewFilters, currentFilters),
          onPick: () => applySavedFilters(viewFilters),
          ...(savedStore.team
            ? { onOptions: () => setViewWindow({ view }), optionsLabel: tFind('views.options', { name: view.name }) }
            : { onDelete: () => void deleteView(view), deleteLabel: tSaved('delete', { name: view.name }) }),
        };
      })),
      add: {
        label: tSaved('saveCurrent'),
        // Nothing picked, or already saved: say what to do instead of opening an empty window.
        onAdd: () => {
          if (!canSaveInboxView(savedStore.allViews, currentFilters, scope)) toast.info(tSaved('pickFirst'));
          else if (findTools) setViewWindow({ view: null });
          else setCreating('view');
        },
      },
    },
    {
      key: 'team',
      icon: Users,
      tone: 'violet',
      title: t('team'),
      items:
        agentFilter.members.length > 1
          ? [
              // No "Everyone": that is All chats; picking the selected member again clears the filter.
              ...agentFilter.members.map((member) => {
                const on = agentFilter.agent?.memberId === member.id && agentFilter.agent.mode === 'assigned';
                const name = member.name || ta('anyAgent');
                const presence = getPresence(member.id);
                return {
                  key: `agent-${member.id}`,
                  label: name,
                  title: `${ta('assignedTo', { name })} · ${tPresence(presence)}`,
                  mark: (
                    <span className="relative shrink-0">
                      <span className={cn('flex size-6 items-center justify-center rounded-full text-[10px] font-semibold', avatarTone(name))} aria-hidden>
                        {initials(name)}
                      </span>
                      <PresenceDot status={presence} label={tPresence(presence)} className="ring-card absolute -end-0.5 -bottom-0.5 ring-2" />
                    </span>
                  ),
                  selected: on,
                  onPick: () => setAgentFilter(on ? null : { memberId: member.id, mode: 'assigned' }),
                };
              }),
            ]
          : [],
    },
  ];
  const railSections = allSections.filter((section) => !(inboxLayout.hidden as ReadonlySet<string>).has(section.key));
  const rail = (
    <InboxFolderRail
      sections={railSections}
      collapsed={railCollapsed}
      onCollapsedChange={setRailCollapsed}
      label={tFolders('title')}
      collapseLabel={t('railCollapse')}
      expandLabel={t('railExpand')}
      arrange={findTools ? { label: tFind('arrange.title'), onOpen: () => setArrangeOpen(true) } : undefined}
      shortcuts={findTools && onShortcuts ? { label: tFind('shortcuts.title'), onOpen: onShortcuts } : undefined}
    />
  );

  // The list's own head: below lg the toolbar (search first), the open-window avatars
  // (desktop puts them in the app header) and, without an open rail, the folder chips.
  const showHead = !toolbarInSlot || !stripInHeader || !railOpen || listSearch;
  const listHead = showHead && (
    <div data-inbox-list-head data-tuck="" data-support-area="inbox.conversation-list.header" className="studio-chat-filters bg-card flex flex-col">
      <div className="flex flex-col gap-2 px-3 pt-3 pb-2 max-sm:px-4">
        {!toolbarInSlot && selectBar && <div className="-mx-3 -mt-1.5 max-sm:-mx-4">{selectBar}</div>}
        {!toolbarInSlot && !selecting && (
          <>
            <div className="flex min-w-0 items-center gap-1.5">
              {searchField('flex-1')}
              {newMessageButton(false)}
            </div>
            <div className="-mx-3 flex min-w-0 items-center max-sm:-mx-4">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto px-3 [mask-image:linear-gradient(to_right,black_calc(100%-28px),transparent)] [scrollbar-width:none] max-sm:px-4 max-sm:pe-8 rtl:[mask-image:linear-gradient(to_left,black_calc(100%-28px),transparent)]">{pills(false)}</div>
              {resetButton && <div className="border-border bg-card shrink-0 border-s pe-2 ps-1">{resetButton}</div>}
            </div>
          </>
        )}
        {!stripInHeader && windowStrip}
        {listSearch && (
          <div data-list-search-row className="flex min-w-0 items-center gap-1.5">
            {searchField('flex-1')}
            {pickedLabel && (
              <button type="button" data-picked-label={pickedLabel.value} onClick={() => pickFolder('all')} className={chip}>
                <span className="max-w-20 truncate">{pickedLabel.label}</span>
                <X className="h-3 w-3" aria-hidden />
              </button>
            )}
            {onSearchMessages && (
              <Tooltip>
                <TooltipTrigger
                  delay={300}
                  render={
                    <button
                      type="button"
                      onClick={() => onSearchMessages(search)}
                      aria-label={t('searchInMessages')}
                      data-search-messages
                      className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors duration-150 focus-visible:outline-2 pointer-coarse:size-11"
                    />
                  }
                >
                  <TextSearch className="size-4" aria-hidden />
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('searchInMessages')}</TooltipContent>
              </Tooltip>
            )}
          </div>
        )}
        {/* With the folded rail beside the list, its icons are All, Unassigned, Mine and Reminders:
            the row keeps only the labels, so the same folders are not listed twice. */}
        {!listSearch && !railOpen && (!railShown || folderEntries.some((entry) => entry.color)) && (
          <InboxFolderBar
            entries={railShown ? folderEntries.filter((entry) => entry.color) : folderEntries}
            active={filter}
            label={tFolders('title')}
            onPick={pickFolder}
            history={railShown ? undefined : { label: tFolders('history'), count: historyCount, selected: inHistory, onPick: pickHistory }}
          />
        )}
        {!toolbarInSlot && chipRow}
      </div>
    </div>
  );
  // The rows on screen are in another order than the one asked for (or the saved order is not known yet).
  const reordering = tools !== undefined && (listSort.pending || (settledKey !== null && sortOf(settledKey) !== sortOf(queryKey)));
  // Nothing in All because every chat is older than 24 hours: say where they are.
  const onlyOlder = listQuery.session === 'current' && !hasPickedChips && !activeChannelFilter && (historyCount ?? 0) > 0;
  const historyNote = inHistory && (
    <div data-history-note className="flex gap-2.5 px-4 pt-3 pb-2">
      <History className="text-muted-foreground size-4 shrink-0" aria-hidden />
      <p className="text-muted-foreground min-w-0 text-xs leading-4">{tFolders('historyHint')}</p>
    </div>
  );

  return (
    <div className="studio-conversation-list border-border bg-card flex h-full w-full min-w-0 flex-col border-e lg:w-72 xl:w-80 2xl:w-[340px]">
      {stripInHeader && createPortal(combinedHeader ? headerBar : windowStrip, headerSlot)}
      {toolbarInSlot && toolbarSlot && createPortal(combinedHeader ? underHeader : toolbar, toolbarSlot)}
      {railShown && railSlot && createPortal(rail, railSlot)}
      <RailCreateDialog
        key={creating === 'view' ? 'view-open' : 'view-closed'}
        open={creating === 'view'}
        onOpenChange={(open) => !open && setCreating(null)}
        title={tSaved('dialogTitle')}
        nameLabel={tSaved('nameLabel')}
        note={tSaved('dialogDescription')}
        submitLabel={tSaved('save')}
        cancelLabel={tNewMessage('cancel')}
        maxLength={MAX_SAVED_FILTER_NAME}
        onCreate={(name) => savedStore.save(name, currentFilters)}
      />
      <RailCreateDialog
        open={creating === 'label' || creating === 'tag'}
        onOpenChange={(open) => !open && setCreating(null)}
        title={creating === 'tag' ? tTags('addTag') : tLabels('add')}
        nameLabel={creating === 'tag' ? tTags('tagNameLabel') : tLabels('name')}
        colourLabel={tLabels('color')}
        submitLabel={creating === 'tag' ? tTags('addTag') : tLabels('add')}
        cancelLabel={tNewMessage('cancel')}
        key={creating ?? 'closed'}
        colours={
          creating === 'tag'
            ? TAG_COLOURS.map((c) => ({ value: c.hex, label: tLabels(`colors.${c.name}`), hex: c.hex }))
            : LABEL_COLORS.map((c) => ({ value: c, label: tLabels(`colors.${c}`), className: LABEL_DOT_CLASS[c] }))
        }
        defaultColour={creating === 'tag' ? TAG_COLOURS[5].hex : 'blue'}
        maxLength={creating === 'tag' ? TAG_NAME_MAX : 40}
        toggle={creating === 'label' && features?.inbox_rules && canEditSettings ? { label: tLabels('topicNew'), hint: tLabels('topicHint') } : undefined}
        onCreate={(name, colour, topic) => (creating === 'tag' ? createTag(name, colour) : createLabel(name, colour, topic))}
      />
      {viewWindow && <ViewDialog view={viewWindow.view} filters={currentFilters} store={savedStore} onClose={() => setViewWindow(null)} />}
      {findTools && <ArrangeInboxDialog open={arrangeOpen} onOpenChange={setArrangeOpen} layout={inboxLayout} views={savedStore.allViews} onShortcuts={onShortcuts} />}
      {listHead}
      {historyNote}

      {/* Conversation Items.
          `min-h-0` is load-bearing: a flex child defaults to
          min-height:auto, so without it this ScrollArea grows to fit
          every conversation instead of shrinking to the remaining
          space — the list then overflows and gets clipped by the
          parent's overflow-hidden with no scrollbar (issue #229).
          data-support-redact: contact names and previews stay out of Khaga Support notes and screenshots. */}
      <ScrollArea className="min-h-0 flex-1" data-support-redact="">
        {loading || starting || reordering || (filtered.length === 0 && settledKey !== queryKey) ? (
          <PageLoading rows={8} />
        ) : loadFailed && filtered.length === 0 ? (
          <InlineError message={t('loadFailed')} onRetry={() => setReloadToken((n) => n + 1)} />
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center px-4 py-12 text-center">
            <span className="bg-muted text-muted-foreground mb-3 flex size-11 items-center justify-center rounded-2xl" aria-hidden>
              <Search className="size-5" />
            </span>
            <p className="text-muted-foreground text-sm">
              {/* An empty channel inbox (nothing to filter) names its channel. */}
              {scope !== 'all' && counts?.views.all === 0
                ? tci(scope === 'instagram' ? 'emptyInstagram' : 'emptyWhatsapp')
                : onlyOlder ? t('olderInHistory') : t('noConversations')}
            </p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {(filter !== 'all' || search || hasPickedChips || activeChannelFilter || sessionFilter !== 'all') && (
                <button
                  type="button"
                  onClick={() => {
                    setSearch('');
                    clearContactFilters();
                    selectFilter('all');
                  }}
                  className="border-border hover:bg-muted inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium"
                >
                  <SlidersHorizontal className="size-3.5" aria-hidden />
                  {t('clearFilters')}
                </button>
              )}
              {onlyOlder && (
                <button
                  type="button"
                  onClick={pickHistory}
                  className="border-border hover:bg-muted inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium"
                >
                  <History className="size-3.5" aria-hidden />
                  {tFolders('history')}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div ref={listRef} className="flex flex-col gap-0.5 px-2 pt-1 pb-3 max-sm:px-1.5" data-support-area="inbox.conversation-list.items">
            {filtered.map((conv) => (
              <ConversationItem
                key={conv.id}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                onSelect={selecting ? (c) => toggleSelected(c.id, false) : handleSelect}
                selection={
                  canBulk
                    ? {
                        selecting,
                        selected: allMatching || selected.has(conv.id),
                        onToggle: (range) => toggleSelected(conv.id, range),
                        label: t('selectRow', { name: rowName(conv, t) }),
                      }
                    : undefined
                }
                t={t}
                tl={tl}
                now={now}
                numbers={rowNumbers}
                igAccounts={rowAccounts}
                pages={multiPage ? messengerPages : NO_PAGES}
                hiddenStage={filter === 'mine' || filter === 'lifecycle-assigned' ? 'assigned' : undefined}
                favourite={folderContext?.favouriteIds?.has(conv.id) ?? false}
                pinned={pinnedSet.has(conv.id.toLowerCase())}
                pinnedLabel={t('pinned')}
                viewing={busyIds?.has(conv.id) ?? false}
                viewingLabel={t('viewingDot')}
                labels={labelsFor(folderContext?.labelsByConversation?.get(conv.id), labelsById)}
                favouriteLabel={tFolders('favourites')}
                optedOutLabel={tConsent('optedOut')}
                missedCall={missedCalls.has(conv.id)}
                missedCallLabel={tCalls('line.missedGlyph')}
                tools={tools && { muted: tools.mutedIds.has(conv.id), mutedLabel: tTools('list.muted'), unreadLabel: tTools('list.unreadMark') }}
                snippet={
                  search.trim() && !(conv.contact?.name ?? '').toLowerCase().includes(search.trim().toLowerCase())
                    ? (searchHits?.get(conv.id) ?? null)
                    : null
                }
                reminderAt={remindersById.get(conv.id) ?? null}
                onContextMenu={
                  onRowAction
                    ? (event) => {
                        event.preventDefault();
                        const rect = event.currentTarget.getBoundingClientRect();
                        // A mouse right-click opens at the pointer; the keyboard (Shift+F10) at the row.
                        const fromKeyboard = event.clientX === 0 && event.clientY === 0;
                        setRowMenu({ conversation: conv, x: fromKeyboard ? rect.left + 16 : event.clientX, y: fromKeyboard ? rect.top + 16 : event.clientY });
                      }
                    : undefined
                }
              />
            ))}
            {nextCursor && (
              <div ref={sentinelRef} className="flex h-12 items-center justify-center" data-list-more>
                {loadingMore && <span className="border-primary size-4 animate-spin rounded-full border-2 border-t-transparent" aria-label={t('loadingMore')} />}
              </div>
            )}
          </div>
        )}
      </ScrollArea>
      {selecting && (
        <BulkBar
          count={selectedCount}
          busy={bulkBusy}
          canSelectAll={!allMatching && allLoadedSelected && total > selected.size}
          total={total}
          members={agentFilter.members}
          openCounts={findTools}
          labels={labels ?? []}
          onSelectAll={() => setAllMatching(true)}
          onAction={askBulk}
          archive={features?.archive && filter !== 'spam' ? (filter === 'archived' ? 'unarchive' : 'archive') : null}
          mute={tools !== undefined}
        />
      )}
      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        title={t('bulkConfirmTitle', { action: confirmAction?.label ?? '', count: selectedCount })}
        body={confirmAction?.action.type === 'archive'
          ? [allMatching ? t('bulkConfirmMatching') : '', tResolve('bulkArchiveConfirm')].filter(Boolean).join(' ')
          : allMatching ? t('bulkConfirmMatching') : t('bulkConfirmResolve')}
        confirmLabel={confirmAction?.label}
        destructive={allMatching}
        onConfirm={async () => {
          // Done, or handed over to the window for the closing reason.
          if (confirmAction) await new Promise<void>((done) => void runBulk(confirmAction.action, done).finally(done));
        }}
      />
      {rowMenu && onRowAction && (
        <RowContextMenu
          x={rowMenu.x}
          y={rowMenu.y}
          conversation={rowMenu.conversation}
          pinned={pinnedSet.has(rowMenu.conversation.id.toLowerCase())}
          archiveOn={features?.archive === true && !(features.spam && rowMenu.conversation.spam_at)}
          own={tools && { muted: tools.mutedIds.has(rowMenu.conversation.id), only: !canBulk }}
          find={findTools ? { tabs: chatTabs } : undefined}
          onClose={() => setRowMenu(null)}
          onAction={(action) => {
            const target = rowMenu.conversation;
            setRowMenu(null);
            if (action === 'pin' || action === 'unpin') {
              void pins.setPinned(target.id, action === 'pin').then((result) => {
                if (result === 'limit') toast.error(t('pinLimit', { count: PIN_LIMIT }));
                else if (result === 'error') toast.error(t('pinFailed'));
              });
              return;
            }
            onRowAction(target, action);
          }}
        />
      )}
    </div>
  );
}

/**
 * A row's right-click menu: mark read or unread, assign to me, close or
 * reopen. Opens at the pointer (or the row, from the keyboard), keeps inside
 * the window, takes focus, and closes on Escape, a click elsewhere or scroll.
 */
export function RowContextMenu({
  x,
  y,
  conversation,
  pinned,
  archiveOn = false,
  own,
  find,
  onClose,
  onAction,
}: {
  x: number;
  y: number;
  conversation: Conversation;
  /** Pinned to the front of the avatar strip (stored for this member). */
  pinned: boolean;
  /** v3.0-a: chats can be archived here (features.archive), and this one is not spam. */
  archiveOn?: boolean;
  /** A01: the member's own mute and unread mark; `only` for a viewer, who may change nothing for the team. */
  own?: { muted: boolean; only: boolean };
  /** A03 (205): offer the preview and, on wide screens, a tab. */
  find?: { tabs: boolean };
  onClose: () => void;
  onAction: (action: RowMenuAction) => void;
}) {
  const t = useTranslations('Inbox.rowMenu');
  const tTools = useTranslations('ChatTools.list');
  const tResolve = useTranslations('InboxResolve');
  const tFind = useTranslations('FindTools');
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(x, window.innerWidth - width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - height - 8)) });
    el.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [x, y]);
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const onScroll = () => onClose();
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [onClose]);
  const ownUnread = own !== undefined && conversation.unread_for_me === true;
  const unread = ownUnread || (!own?.only && conversation.unread_count > 0);
  const team = !own?.only;
  const closed = conversation.status === 'closed';
  type Item = { action: RowMenuAction; label: string; icon: ReactNode };
  const items: Item[] = [
    ...(find ? [{ action: 'preview', label: tFind('preview.action'), icon: <Eye className="size-4" /> } satisfies Item] : []),
    ...(find?.tabs ? [{ action: 'open-tab', label: tFind('tabs.open'), icon: <SquarePlus className="size-4" /> } satisfies Item] : []),
    { action: pinned ? 'unpin' : 'pin', label: pinned ? t('unpin') : t('pin'), icon: pinned ? <PinOff className="size-4" /> : <Pin className="size-4" /> },
  ];
  if (team || unread)
    items.push({ action: unread ? 'read' : 'unread', label: unread ? t('markRead') : t('markUnread'), icon: unread ? <MailOpen className="size-4" /> : <Mail className="size-4" /> });
  if (own) {
    if (!ownUnread) items.push({ action: 'unread-for-me', label: tTools('unreadForMe'), icon: <MailWarning className="size-4" /> });
    items.push(own.muted
      ? { action: 'unmute', label: tTools('unmute'), icon: <Bell className="size-4" /> }
      : { action: 'mute', label: tTools('mute'), icon: <BellOff className="size-4" /> });
  }
  if (team) {
    items.push(
      { action: 'assign-me', label: t('assignToMe'), icon: <UserPlus className="size-4" /> },
      { action: closed ? 'reopen' : 'close', label: closed ? t('reopen') : t('close'), icon: closed ? <RotateCcw className="size-4" /> : <Check className="size-4" /> },
    );
    if (archiveOn && closed)
      items.push(isArchived(conversation)
        ? { action: 'unarchive', label: tResolve('unarchive'), icon: <ArchiveRestore className="size-4" /> }
        : { action: 'archive', label: tResolve('archive'), icon: <Archive className="size-4" /> });
  }
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const index = buttons.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length;
      buttons[next]?.focus();
    }
  };
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={t('label')}
      onKeyDown={move}
      style={{ left: pos.left, top: pos.top }}
      className="border-border bg-popover text-popover-foreground fixed z-50 min-w-48 rounded-lg border p-1 shadow-lg"
    >
      {items.map((item) => (
        <button
          key={item.action}
          type="button"
          role="menuitem"
          onClick={() => onAction(item.action)}
          className={cn('hover:bg-muted focus-visible:bg-muted flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none [&_svg]:text-muted-foreground', own && 'pointer-coarse:min-h-11')}
        >
          {item.icon}
          {item.label}
        </button>
      ))}
    </div>
  );
}


/**
 * Edit mode's bar under the list (Apple's way): Select All or Deselect All
 * and how many are ticked, "Select all N" when every loaded row is ticked and
 * more match, then Assign, Resolve, Label and Mark (read or unread) as 44px toolbar items.
 */
export function BulkBar({
  count,
  busy,
  canSelectAll,
  total,
  members,
  labels,
  onSelectAll,
  onAction,
  archive = null,
  mute = false,
  openCounts = false,
}: {
  count: number;
  busy: boolean;
  canSelectAll: boolean;
  total: number;
  members: { id: string; name: string }[];
  labels: ConversationLabel[];
  onSelectAll: () => void;
  onAction: (action: BulkAction, label: string) => void;
  /** v3.0-a: the archive button to offer; null while the switch is off and in the Spam view. */
  archive?: 'archive' | 'unarchive' | null;
  /** A01: offer mute and unmute (for the member only) in the Mark menu. */
  mute?: boolean;
  /** A03: the number of open chats beside each name in the Assign menu. */
  openCounts?: boolean;
}) {
  const counts = useOpenCounts(openCounts);
  const t = useTranslations('Inbox.conversationList');
  const tResolve = useTranslations('InboxResolve');
  const tTools = useTranslations('ChatTools.list');
  const ta = useTranslations('Inbox.agentFilter');
  const item = 'text-primary hover:bg-muted inline-flex h-11 min-w-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[11px] font-medium disabled:text-muted-foreground disabled:opacity-60';
  const off = busy || count === 0;
  const tooMany = t('bulkTooMany', { max: MAX_BULK.toLocaleString() });
  return (
    <div
      role="toolbar"
      aria-label={t('bulkActions')}
      data-bulk-bar
      data-support-area="inbox.conversation-list.bulk-actions"
      className="border-border bg-card flex shrink-0 flex-col border-t px-2 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]"
    >
      {/* The count and Select All live in the top bar; here only the offer to take every match. */}
      {canSelectAll && (
        <div className="flex min-w-0 justify-center text-sm">
          {total <= MAX_BULK ? (
            <button type="button" onClick={onSelectAll} className="text-primary h-9 px-1 font-medium" data-bulk-select-all>
              {t('selectAllMatching', { count: total })}
            </button>
          ) : (
            <span className="text-muted-foreground truncate py-2 text-xs" title={tooMany}>
              {tooMany}
            </span>
          )}
        </div>
      )}
      <div className="flex min-w-0 items-stretch gap-0.5">
        <DropdownMenu onOpenChange={counts.load}>
          <DropdownMenuTrigger className={item} disabled={off} data-bulk-assign>
            <UserPlus className="size-5" aria-hidden />
            {t('bulkAssign')}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" className="border-border bg-popover max-h-[60vh] w-56 overflow-y-auto">
            {members.map((member) => (
              <DropdownMenuItem key={member.id} className="min-h-11" onClick={() => onAction({ type: 'assign', agentId: member.id }, t('bulkAssign'))}>
                <span className="min-w-0 flex-1 truncate">{member.name || ta('anyAgent')}</span>
                {counts.textOf(member.id) && <span data-open-count className="text-muted-foreground shrink-0 text-xs">{counts.textOf(member.id)}</span>}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator className="bg-border" />
            <DropdownMenuItem className="min-h-11" onClick={() => onAction({ type: 'assign', agentId: null }, t('bulkUnassign'))}>
              {t('bulkUnassign')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <button type="button" className={item} disabled={off} onClick={() => onAction({ type: 'resolve' }, t('bulkResolve'))} data-bulk-resolve>
          <Check className="size-5" aria-hidden />
          {t('bulkResolve')}
        </button>
        {archive === 'archive' && (
          <button type="button" className={item} disabled={off} onClick={() => onAction({ type: 'archive' }, tResolve('bulkArchive'))} data-bulk-archive>
            <Archive className="size-5" aria-hidden />
            {tResolve('bulkArchive')}
          </button>
        )}
        {archive === 'unarchive' && (
          <button type="button" className={item} disabled={off} onClick={() => onAction({ type: 'unarchive' }, tResolve('bulkUnarchive'))} data-bulk-unarchive>
            <ArchiveRestore className="size-5" aria-hidden />
            {tResolve('bulkUnarchive')}
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger className={item} disabled={off || labels.length === 0} data-bulk-label>
            <TagIcon className="size-5" aria-hidden />
            {t('bulkLabel')}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" className="border-border bg-popover max-h-[60vh] w-56 overflow-y-auto">
            {labels.map((label) => (
              <DropdownMenuItem key={label.id} onClick={() => onAction({ type: 'label', labelId: label.id }, t('bulkLabel'))} className="min-h-11 gap-2">
                <LabelDot color={label.color} />
                <span className="truncate"><Bdi>{label.name}</Bdi></span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger className={item} disabled={off} data-bulk-mark>
            <CheckCheck className="size-5" aria-hidden />
            {t('bulkMark')}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" className="border-border bg-popover w-56">
            <DropdownMenuItem className="min-h-11" onClick={() => onAction({ type: 'read' }, t('bulkMarkRead'))} data-bulk-read>
              {t('bulkMarkRead')}
            </DropdownMenuItem>
            <DropdownMenuItem className="min-h-11" onClick={() => onAction({ type: 'unread' }, t('bulkMarkUnread'))} data-bulk-unread>
              {t('bulkMarkUnread')}
            </DropdownMenuItem>
            {mute && (
              <>
                <DropdownMenuSeparator className="bg-border" />
                {(['mute', 'unmute'] as const).map((type) => (
                  <DropdownMenuItem key={type} className="min-h-11" onClick={() => onAction({ type }, tTools(type))} data-bulk-mute={type}>
                    {tTools(type)}
                  </DropdownMenuItem>
                ))}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

/** The row's name when the contact has none: Instagram user, website visitor (v1.2-w3), Facebook user (v2.3-f), else Unknown. */
function rowNameFallback(channel: ConversationChannel): string {
  return channel === 'instagram' ? 'instagramUser' : channel === 'webchat' ? 'websiteVisitor' : channel === 'messenger' ? 'facebookUser' : 'unknown';
}

/** The name a row shows, also used in its selection label. */
export function rowName(conversation: Conversation, t: (key: string) => string): string {
  return safeName(conversation.contact?.name) || conversation.contact?.phone || t(rowNameFallback(conversationChannel(conversation)));
}

function ChannelDot({ channel }: { channel: ConversationChannel }) {
  return <ChannelGlyph channel={channel} className="size-3.5" />;
}

interface ConversationItemProps {
  /** The stage the open folder already names (Mine is all Assigned): its pill is left out. */
  hiddenStage?: ConversationLifecycleState;
  conversation: Conversation;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  t: ReturnType<typeof useTranslations>;
  tl: ReturnType<typeof useTranslations>;
  /** Session clock, shared with the list so SLA labels tick together. */
  now: number;
  /** The workspace's numbers when it has two or more, else empty. */
  numbers: WhatsAppNumberDto[];
  /** The workspace's Instagram accounts when it has two or more, else empty. */
  igAccounts: InstagramAccountOption[];
  /** The workspace's Facebook Pages when two or more are connected, else empty. */
  pages?: MessengerPageOption[];
  /** Stage 5: the member marked it a favourite. */
  favourite?: boolean;
  /** Pinned to the front of the avatar strip (stored for this member). */
  pinned?: boolean;
  pinnedLabel?: string;
  /** v1.1-f: another member has this chat open now (eye dot). */
  viewing?: boolean;
  viewingLabel?: string;
  /** Stage 5: its labels, in name order. */
  labels?: ConversationLabel[];
  favouriteLabel?: string;
  /** Accessible name of the opted-out mark. */
  optedOutLabel?: string;
  /** v2.0-d: a WhatsApp call was missed in the last 48 hours and nobody called back. */
  missedCall?: boolean;
  missedCallLabel?: string;
  /** A01: the member muted it, the two marks' names, and formatted previews; absent while the chat tools are off. */
  tools?: { muted: boolean; mutedLabel: string; unreadLabel: string };
  /** A search hit inside an older message, its matches marked (search-snippet.ts). */
  snippet?: string | null;
  /** The member's next follow-up reminder on this chat (ISO), shown as a bell tag. */
  reminderAt?: string | null;
  /** Right-click (or Shift+F10) opens the row menu. */
  onContextMenu?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  /** The row's tick box (bulk actions); shown on hover, or always while selecting. */
  selection?: { selecting: boolean; selected: boolean; onToggle: (range: boolean) => void; label: string };
}

/** The stage a chat has until someone acts on it (lifecycleOf's fallback); rows show no pill for it. */
const DEFAULT_LIFECYCLE: ConversationLifecycleState = 'requesting';

/** A01: the order a list query (its URL parameters) asks for; null for the usual one. */
const sortOf = (params: string) => new URLSearchParams(params).get('sort');

/** Under an hour left in the 24-hour window, the row says so in red. */
const WINDOW_WARN_MS = 60 * 60 * 1000;

const NO_NUMBERS: WhatsAppNumberDto[] = [];
const NO_ACCOUNTS: InstagramAccountOption[] = [];
const NO_PAGES: MessengerPageOption[] = [];
const NO_LABELS: ConversationLabel[] = [];

/** The labels of one conversation, in the workspace's label order. */
function labelsFor(ids: ReadonlySet<string> | undefined, byId: ReadonlyMap<string, ConversationLabel>): ConversationLabel[] {
  if (!ids?.size) return NO_LABELS;
  return [...byId.values()].filter((label) => ids.has(label.id));
}

export function ConversationItem({
  conversation,
  isActive,
  onSelect,
  t,
  tl,
  now,
  numbers,
  igAccounts,
  pages = NO_PAGES,
  favourite = false,
  pinned = false,
  pinnedLabel,
  viewing = false,
  viewingLabel,
  labels = NO_LABELS,
  favouriteLabel,
  optedOutLabel,
  missedCall = false,
  missedCallLabel,
  tools,
  snippet = null,
  reminderAt = null,
  hiddenStage,
  onContextMenu,
  selection,
}: ConversationItemProps) {
  const format = useFormatter();
  const contact = conversation.contact;
  const channel = conversationChannel(conversation);
  const lifecycle = lifecycleOf(conversation);
  const sla = firstResponseSla(conversation, now);
  // An Instagram contact has no phone, and only gets a name once Meta shares the profile.
  const displayName = rowName(conversation, t);
  // Same seed as the thread header and contact panel, so a person keeps one colour.
  const avatarSeed = contact?.name || (contact ? contactHandle(contact) : '') || displayName;
  const avatarText = initials(safeName(avatarSeed));
  // A web chat (v1.2-w3) has no 24-hour window.
  const window24 = channel === 'webchat' ? null : rowWindow(conversation.last_customer_message_at, now);

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);
  const shiftRef = useRef(false);
  // A01: the member's own mark looks like unread; the open chat never does (opening it takes the mark away).
  const unread = conversation.unread_count > 0 || (tools !== undefined && !isActive && conversation.unread_for_me === true);
  const unreadLabel = conversation.unread_count > 0 ? t('unreadCount', { count: conversation.unread_count }) : tools?.unreadLabel;

  return (
    <div className="group/row relative" data-row-selected={selection?.selected || undefined}>
    {selection?.selecting && (
      // Select mode only (the toolbar's Select). The avatar stays; tapping it turns it into a blue tick disc
      // (the avatar shrinks away as the disc grows in). Unticked, a dashed ring on hover says it is tappable. Shift-click ticks a range.
      <div
        onClickCapture={(event) => {
          shiftRef.current = event.shiftKey;
        }}
        className={cn(
          'absolute top-2 start-2.5 z-10 flex size-10 items-center justify-center'
        )}
      >
        <Checkbox
          checked={selection.selected}
          onCheckedChange={() => selection.onToggle(shiftRef.current)}
          aria-label={selection.label}
          data-row-checkbox
          className="border-primary/50 size-10 scale-100 rounded-full border-2 border-dashed bg-transparent opacity-100 shadow-none transition-[opacity,transform,background-color,border-color] duration-200 ease-out hover:border-primary focus-visible:border-primary data-[checked]:scale-100 data-[checked]:border-solid data-[checked]:border-primary data-[checked]:opacity-100 data-[checked]:shadow-[0_2px_8px_-2px_color-mix(in_oklab,var(--primary)_60%,transparent)] [&_svg]:size-5 [&_svg]:stroke-[3] [&_[data-slot=checkbox-indicator]]:animate-in [&_[data-slot=checkbox-indicator]]:zoom-in-50 [&_[data-slot=checkbox-indicator]]:duration-200"
        />
      </div>
    )}
    <button
      type="button"
      onClick={handleClick}
      onContextMenu={onContextMenu}
      data-conversation-id={conversation.id}
      aria-current={isActive ? 'true' : undefined}
      data-unread={unread || undefined}
      className={cn(
        'studio-conversation hover:bg-muted/60 flex w-full min-w-0 items-start gap-2.5 rounded-xl px-2.5 py-2 text-start',
        isActive && 'bg-primary/10 hover:bg-primary/10',
        selection?.selected && 'bg-primary/[0.07] hover:bg-primary/10'
      )}
    >
      {/* Avatar */}
      <div
        className={cn(
          'relative flex size-10 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold',
          avatarTone(avatarSeed),
          // Select mode: the avatar blurs back under the dashed select ring; ticked, it gives way to the blue disc.
          selection?.selecting && (selection.selected ? 'scale-50 opacity-0' : 'scale-90 opacity-50 blur-[1.5px]'),
          'transition-[opacity,transform,filter] duration-200 ease-out'
        )}
      >
        {window24 && <WindowRing share={window24.share} urgency={window24.urgency} />}
        <ContactPhoto src={contact?.avatar_url} alt={displayName} className="size-10 rounded-full object-cover" fallback={avatarText} />
        <ChannelGlyph channel={channel} className="ring-card absolute -end-1 -bottom-1 size-[18px] ring-2" />
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-foreground flex min-w-0 items-center gap-1 truncate text-sm font-semibold">
            <span className="truncate"><Bdi>{displayName}</Bdi></span>
            {pinned && (
              <Pin className="text-muted-foreground h-3 w-3 shrink-0 rotate-45" aria-label={pinnedLabel} data-row-pinned />
            )}
            {viewing && (
              <Eye className="text-muted-foreground h-3 w-3 shrink-0" aria-label={viewingLabel} data-row-viewing />
            )}
            {favourite && (
              <Star className="h-3 w-3 shrink-0 fill-amber-400 text-amber-500" aria-label={favouriteLabel} />
            )}
            {channel === 'whatsapp' && contact?.opted_out_at && (
              <BellOff className="h-3 w-3 shrink-0 text-red-500" aria-label={optedOutLabel} data-row-opted-out />
            )}
            {missedCall && (
              <PhoneMissed className="h-3 w-3 shrink-0 text-red-500" aria-label={missedCallLabel} data-row-missed-call />
            )}
          </span>
          <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
            {/* The avatar ring shows the window; the time left is written only in its last hour. */}
            {window24 && window24.remainingMs < WINDOW_WARN_MS && (
              <span
                data-window-left
                title={t('windowLeft', { time: window24.left })}
                className={cn('inline-flex items-center gap-0.5 font-semibold', WINDOW_TEXT.closing)}
              >
                <Clock className="size-3" aria-hidden />
                {window24.left}
              </span>
            )}
            {/* The last message's time shows in the contact panel's profile card, not on every row. */}
            {tools?.muted && (
              <span role="img" aria-label={tools.mutedLabel} title={tools.mutedLabel} data-row-muted>
                <BellOff className="size-3" aria-hidden />
              </span>
            )}
            {unread && (
              <span
                className="studio-unread-count bg-primary size-2 shrink-0 rounded-full"
                role="img"
                aria-label={unreadLabel}
                title={unreadLabel}
              />
            )}
          </span>
        </div>
        <div className="mt-0.5 flex items-center gap-2">
          <p className={cn('customer-text truncate text-[13px]', unread ? 'text-foreground font-medium' : 'text-muted-foreground')}>
            {snippet
              ? splitSnippet(snippet).map((part, i) =>
                  part.match ? (
                    <mark key={i} className="bg-primary/15 text-foreground rounded-sm px-0.5 font-semibold">{part.text}</mark>
                  ) : (
                    <Fragment key={i}>{part.text}</Fragment>
                  )
                )
              : conversation.last_message_text === DELETED_PREVIEW
                ? t('deletedMessage')
                : conversation.last_message_text === HIDDEN_PREVIEW
                  ? t('hiddenMessage')
                  : tools && conversation.last_message_text
                    ? <WhatsAppFormatting value={channel === 'whatsapp'}><FormattedText text={conversation.last_message_text} inline /></WhatsAppFormatting>
                    : conversation.last_message_text || t('noMessagesYet')}
          </p>
        </div>
        {reminderAt && (
          <p
            data-row-reminder
            title={t('reminderTag', { when: format.dateTime(new Date(reminderAt), { dateStyle: 'medium', timeStyle: 'short' }) })}
            className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] font-medium text-red-600 dark:text-red-400"
          >
            <Bell className="h-3 w-3 shrink-0" aria-hidden />
            <span className="truncate">
              {t('reminderDue', { when: format.dateTime(new Date(reminderAt), { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) })}
            </span>
          </p>
        )}
        {conversation.ad_referral_at && (
          <AdFreeWindowChip className="mt-0.5" referralAt={conversation.ad_referral_at} firstReplyAt={conversation.ad_first_reply_at} now={now} />
        )}
        {/* Labels first (ManyChat), then the state chips the row already had. */}
        <div className="mt-1 flex h-5 min-w-0 flex-wrap content-start items-center gap-x-1.5 overflow-hidden">
          {labels.map((label) => (
            <span key={label.id} className="bg-muted text-muted-foreground inline-flex min-w-0 items-center gap-1 rounded-full px-2 py-px text-[11px] font-medium">
              <LabelDot color={label.color} className="h-1.5 w-1.5" />
              <span className="max-w-20 truncate"><Bdi>{label.name}</Bdi></span>
            </span>
          ))}
          {/* Requesting is where every new chat starts: only the other stages are worth a pill. */}
          {lifecycle !== DEFAULT_LIFECYCLE && lifecycle !== hiddenStage && <LifecycleChip state={lifecycle} label={tl(lifecycle)} />}
          {sla && <SlaBadge sla={sla} t={t} tl={tl} />}
          {channel === 'whatsapp' && (
            <ConversationNumberBadge conversation={conversation} numbers={numbers} className="min-w-0" />
          )}
          {(channel === 'instagram' || channel === 'messenger') && (
            <ConversationAccountBadge conversation={conversation} accounts={channel === 'messenger' ? pages : igAccounts} className="min-w-0" />
          )}
        </div>
      </div>
    </button>
    </div>
  );
}

const LIFECYCLE_CHIP_CLASSES: Record<ConversationLifecycleState, string> = {
  bot: 'bg-violet-500/10 text-violet-700 dark:text-violet-300',
  requesting: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  assigned: 'bg-primary/10 text-primary',
  resolved: 'bg-muted text-muted-foreground',
};

/** Small lifecycle state pill (Bot / Requesting / Assigned / Resolved). */
export function LifecycleChip({
  state,
  label,
  className,
}: {
  state: ConversationLifecycleState;
  label: string;
  className?: string;
}) {
  return (
    <span
      data-lifecycle={state}
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-px text-[11px] font-medium',
        LIFECYCLE_CHIP_CLASSES[state],
        className
      )}
    >
      {state === 'bot' && <Bot className="h-2.5 w-2.5" aria-hidden />}
      {label}
    </span>
  );
}

/**
 * First-response SLA countdown ("Reply in 12m") or breach ("Overdue 2h").
 * `t` is the Inbox.conversationList translator, `tl` InboxLifecycle.
 */
export function SlaBadge({
  sla,
  t,
  tl,
  className,
}: {
  sla: FirstResponseSla;
  t: ReturnType<typeof useTranslations>;
  tl: ReturnType<typeof useTranslations>;
  className?: string;
}) {
  const breached = sla.kind === 'breached';
  const duration = compactDuration(breached ? sla.msOver : sla.msLeft);
  const { formatWith } = useWorkspaceTime();
  const due = formatWith(sla.dueAt, { hour: '2-digit', minute: '2-digit' });
  return (
    <span
      data-sla={sla.kind}
      title={breached ? tl('slaBreached') : tl('slaDue', { time: due })}
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 text-[10px] tabular-nums',
        breached ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground',
        className
      )}
    >
      {breached ? (
        <AlertTriangle className="h-3 w-3" aria-hidden />
      ) : (
        <Clock className="h-3 w-3" aria-hidden />
      )}
      {breached ? t('slaOverdue', duration) : t('slaDueIn', duration)}
    </span>
  );
}

/** A count in a menu row, as a soft pill; nothing when there is no count. */
function StatusCount({ value }: { value: number | null | undefined }) {
  if (value == null) return null;
  return <span className="bg-muted text-muted-foreground rounded-full px-1.5 text-[11px] leading-[18px] font-semibold tabular-nums">{value}</span>;
}
