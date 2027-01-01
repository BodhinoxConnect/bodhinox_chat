"use client";
import { SlidingPill } from '@/components/ui/sliding-pill';
import { authFetch } from "@/lib/auth/client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  ArrowLeftRight,
  Workflow,
  Plus,
  Trash2,
  Pencil,
  Loader2,
  Copy,
  Search,
  Split,
  Folder,
  FileDown,
  FileUp,
  FolderInput,
  Check,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  FolderOpen,
  FolderPlus,
  Layers,
  LayoutGrid,
  ListOrdered,
  List as ListIcon,
  MoreHorizontal,
  RotateCcw,
  FileText,
  PenLine,
  X,
  SlidersHorizontal,
  Star,
} from "lucide-react";

import { FlowOrderDialog, type FlowOrderRequest } from "@/components/flows/flow-order-dialog";
import { LoadFlowsDialog, SaveFlowsDialog } from "@/components/flows/flow-file-dialogs";
import { usePostSearch, type PostSearch } from "@/components/flows/use-post-search";
import { KeywordRepliesOffBar, putFlowTools, useFlowTools } from "@/components/automation/flow-tools";
import { postLinkCode } from "@/lib/instagram/post-link";
import { useFormatter, useNow, useTranslations } from "next-intl";
import { useCan } from "@/hooks/use-can";
import { useFeature } from "@/hooks/use-feature";
import { Button } from "@/components/ui/button";
import { HealthLink, HealthMenuItem } from "@/components/automation/health/health-link";
import { GatedButton } from "@/components/ui/gated-button";
import { InlineError } from "@/components/ui/inline-error";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { EmptyState as UiEmptyState } from "@/components/ui/empty-state";
import { PageLoading } from "@/components/ui/page-loading";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import { RailTip } from "@/components/ui/rail-tip";
import { ChannelGlyph } from "@/components/inbox/channel-glyph";
import { PanelIcon } from "@/components/inbox/panel-icon";
import type { LucideIcon } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { TemplateSummary } from "@/components/flows/template-gallery";
import type { AccountMember, Channel } from "@/types";
import { cn } from "@/lib/utils";
import { creatorLabel, type CreatorLabel } from "@/lib/flows/creator-label";
import { channelPath } from "@/lib/channels/routes";
import { GuidedSetupSheet, type GuidedSetupRequest } from "@/components/instagram/guided-setup-sheet";
import { effectiveTriggers } from "@/lib/flows/flow-triggers";
import { isKnownTrigger } from "@/lib/automations/trigger-meta";
import type { FlowTriggerConfig, FlowTriggerType } from "@/lib/flows/types";
import { splitFlow } from "./split-flow";
import { triggerTitleKey } from "./triggers/trigger-form";
import { channelCopyNotice } from "@/lib/flows/copy-notice";
import { navChannels } from "@/components/layout/page-search-navigation";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { usePathname, useSearchParams } from "next/navigation";
import { createPortal } from "react-dom";
import { useHeaderActions } from "@/components/layout/header-slot";
import {
  automationItems,
  canSwitch,
  flowOwner,
  displayStatus as itemDisplayStatus,
  itemMatches,
  KIND_TABS,
  parseTriggerFilter,
  SEQUENCE_TRIGGER,
  STATUS_FILTERS,
  triggerOptions,
  type AutomationItem,
  type AutomationKind,
  type FlowRow,
  type ItemStatus,
  type KindTab,
  type RuleRow,
  type SequenceRow,
  type StatusFilter,
} from "@/components/automation/automation-items";
import { duplicateRule, removeItem, rename, setLive } from "@/components/automation/automation-actions";
import { KIND_ICON, NewAutomationDialog, type NewAutomationInput } from "@/components/automation/new-automation-dialog";
import { isEmptyFolderView, newAutomationFolder } from "@/components/flows/new-in-folder";
import { RenameDialog } from "@/components/automation/rename-dialog";
import { CopyToFlowDialog, type CopyToFlowRule } from "@/components/automation/copy-to-flow-dialog";
import { RulesMovingBanner } from "@/components/automation/rules-moving-banner";
import { rulesTabHidden, useRulesIntoFlows } from "@/hooks/use-rules-into-flows";
import { itemSentences, TriggerSentence } from "@/components/automation/trigger-sentence";
import { isEventTriggerType } from "@/lib/events/types";
import { sequenceApi, sequenceErrorKey } from "@/components/sequences/sequence-api";
import { sequencePath } from "@/components/sequences/sequence-format";
import { useInstagramAccountsState } from "@/components/instagram/use-instagram-accounts";
import { numberLabel, useWhatsAppNumbers } from "@/components/settings/numbers/use-whatsapp-numbers";

/**
 * Automation: flows, rules and sequences in one list (`channel="all"`,
 * /automation), with a search box and one Filters panel (channel, status,
 * folder and a trigger filter grouped by channel); what is picked shows as
 * removable chips under the bar (a ?kind= link narrows it to one kind too). Each row shows what starts it as a
 * sentence with chips, a status pill, runs, click-through rate (flows only:
 * the API returns it for flows), when it changed and a Live switch:
 * turning it on publishes a flow, activates a rule or resumes a sequence,
 * and the server's checks refuse one with problems (the toast says how many
 * and opens it). The row menu opens, duplicates, renames, moves (flow
 * folders), splits (a legacy flow on both channels), restores (archived
 * flows), shows a rule's logs and deletes.
 *
 * A06, while its switch is on: a star on each flow and a Favourites view, the
 * "Answer order" window for admins, a yellow bar while keyword replies are
 * off, and the search box takes the link of an Instagram post.
 *
 * A06 (127), with `files`: "Save as file" and "Load from file" (flow-file-dialogs.tsx).
 *
 * A single channel (`whatsapp` / `instagram`) keeps the earlier per-channel
 * flows list with folders. Deleting a flow that was ever live archives it
 * (restorable); a draft or an archived flow is deleted; a rule is deleted; a
 * sequence is archived (its subscribers stop). The section's Basic tab
 * (/automation/basic) holds the always-on replies. Open to every
 * authenticated user; the APIs enforce role, CSRF, tenancy and the channel rules.
 */

export type { FlowRow } from "@/components/automation/automation-items";

interface FolderRow {
  id: string;
  name: string;
  flow_count: number;
}

/** Folder filter: every flow, the top level only, or one folder. */
type FolderFilter = "all" | "none" | string;

export const displayStatus = itemDisplayStatus;

/** Whether a flow passes the list's filters (status, trigger type, folder, search). */
export function flowMatches(flow: FlowRow, filters: { status: StatusFilter; trigger: FlowTriggerType | "all"; folder: FolderFilter; query: string }): boolean {
  return itemMatches(automationItems([flow], [], [])[0], { ...filters, kind: "all", channel: "all" });
}

// Best-effort, like the flow builder's member picker. Returns null when the
// roster could not be loaded (older deployment, failed request), so cards
// drop the created-by line instead of claiming the creator left. Members
// with no visible name stay in the map so they are not mistaken for former
// members.
async function loadMemberNames(): Promise<Map<string, string> | null> {
  try {
    const res = await authFetch("/api/account/members", { cache: "no-store" });
    if (!res.ok) return null;
    const json = (await res.json()) as { members?: AccountMember[] };
    return new Map((json.members ?? []).map((m) => [m.user_id, m.full_name || m.email || ""]));
  } catch {
    return null;
  }
}

async function errorText(res: Response, fallback: string): Promise<string> {
  const json = (await res.json().catch(() => null)) as { error?: string } | null;
  return json?.error ?? fallback;
}

const isKindTab = (value: string | null): value is KindTab => !!value && (KIND_TABS as readonly string[]).includes(value);

/**
 * `kind` makes the list one of Automation's tabs (ManyChat's layout): My Automations lists flows,
 * Sequences and Rules their own kind. Without it the list holds every kind.
 */
export function FlowList({ channel, kind, files = false }: {
  channel: Channel | "all"; kind?: AutomationKind;
  /** FLOW_FILES_ENABLED, from the page. */
  files?: boolean;
}) {
  const router = useRouter();
  const unified = channel === "all";
  const { data: channelData } = useWorkspaceChannels();
  const enabledChannels = navChannels(channelData?.enabled);
  const instagramOn = enabledChannels.includes("instagram") && (unified || channel === "instagram");
  const searchParams = useSearchParams();
  const initialFilter = searchParams.get("channel");
  const initialKind = searchParams.get("kind");
  const [channelFilter, setChannelFilter] = useState<"all" | Channel>(
    initialFilter === "whatsapp" || initialFilter === "instagram" ? initialFilter : "all",
  );
  const [kindTab, setKindTab] = useState<KindTab>(kind ?? (unified && isKindTab(initialKind) ? initialKind : "all"));
  // The channel a new automation starts on: the list's own, or the channel filter's, else the first enabled one.
  const createChannel: Channel = unified
    ? (channelFilter !== "all" && enabledChannels.includes(channelFilter) ? channelFilter : enabledChannels[0])
    : channel;
  /** The section a flow opens in (a legacy 'any' flow opens in WhatsApp in the unified list). */
  const sectionOf = (item: { channel: Channel | "any" }): Channel =>
    unified ? (item.channel === "instagram" ? "instagram" : "whatsapp") : channel;
  const canCreate = useCan("send-messages");
  const admin = useCan("edit-settings");
  const t = useTranslations("Flows.list");
  const tRow = useTranslations("Flows.listRow");
  const tFolders = useTranslations("Flows.folders");
  const tSection = useTranslations("Flows.channelSection");
  const tChannelName = useTranslations("Inbox.channel");
  const tGate = useTranslations("GatedButton");
  const tList = useTranslations("AutomationList");
  const tManage = useTranslations("AutomationList.manage");
  const tFile = useTranslations("Flows.file");
  const tBuilder = useTranslations("Flows.builder");
  const tUi = useTranslations("UiKit");
  const headerActions = useHeaderActions();
  const tRules = useTranslations("Automations.builder.triggers");
  const tSeq = useTranslations("Instagram.sequences");
  const confirm = useConfirm();
  const [flows, setFlows] = useState<FlowRow[]>([]);
  // A flow tied to one number or Instagram account names it, with 2+ of that kind only.
  const tNumbers = useTranslations("whatsappNumbers");
  const { numbers: whatsappNumbers } = useWhatsAppNumbers();
  const instagram = useInstagramAccountsState();
  const igAccounts = instagram.accounts;
  const ownerLabel = (flow: FlowRow): string | null => {
    const owner = flowOwner(flow);
    if (owner?.kind === "number" && whatsappNumbers.length > 1) {
      const number = whatsappNumbers.find((n) => n.id === owner.id);
      return number ? numberLabel(number, tNumbers) : null;
    }
    if (owner?.kind === "account" && igAccounts.length > 1) return igAccounts.find((a) => a.id === owner.id)?.label ?? null;
    return null;
  };
  // A06: null while its switch is off, and then nothing below shows.
  const tools = useFlowTools();
  const flowKind = kind === undefined || kind === "flow";
  const favourites = new Set(tools?.settings.favourite_flows);
  // The Favourites view: what was starred when it was opened, so a star taken off by mistake can be put back. Null is off.
  const [starred, setStarred] = useState<ReadonlySet<string> | null>(null);
  const [ordering, setOrdering] = useState<FlowOrderRequest | null>(null);
  // A06 (127): the flows ticked when "Save as file" opens (null: closed), and whether "Load from file" is open.
  const [savingFile, setSavingFile] = useState<string[] | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [sequences, setSequences] = useState<SequenceRow[]>([]);
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [loading, setLoading] = useState(true);
  // The flow list failed to load: show what happened and Retry, never "no flows yet".
  const [loadError, setLoadError] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  // ?new=1 (Home's "Start from a template") opens the template gallery straight away.
  const [createOpen, setCreateOpen] = useState(() => searchParams.get("new") === "1");
  const [creating, setCreating] = useState(false);
  // Instagram's guided setups open as a side sheet over this list. Each open is a new request (its own
  // number), so picking the same setup twice opens it twice; links from elsewhere (Instagram Home, the old
  // Quick automations address) carry ?wizard=<setup> or ?edit=<flow id> instead.
  const pathname = usePathname();
  const [guided, setGuided] = useState<GuidedSetupRequest | null>(null);
  const guidedCount = useRef(0);
  const openGuided = (request: { wizard?: string; editId?: string }) => {
    setCreateOpen(false);
    guidedCount.current += 1;
    setGuided({ wizard: request.wizard ?? null, editId: request.editId ?? null, n: guidedCount.current });
  };
  const urlWizard = unified ? searchParams.get("wizard") : null;
  const urlEdit = unified ? searchParams.get("edit") : null;
  useEffect(() => {
    if (urlWizard || urlEdit) openGuided({ wizard: urlWizard ?? undefined, editId: urlEdit ?? undefined });
  }, [urlWizard, urlEdit]);
  const closeGuided = (changed: boolean) => {
    setGuided(null);
    // A new draft was saved: show it in the list.
    if (changed) setRetryToken((n) => n + 1);
    if (!urlWizard && !urlEdit) return;
    // Opened from a link: drop ?wizard= / ?edit= so a reload doesn't open it again.
    const next = new URLSearchParams(searchParams.toString());
    next.delete("wizard");
    next.delete("edit");
    next.delete("new");
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname);
  };
  const [templates, setTemplates] = useState<TemplateSummary[]>([]);
  const [memberNames, setMemberNames] = useState<Map<string, string> | null>(null);
  const [query, setQuery] = useState("");
  // List (rows with columns) or grid (cards); read after mount so the server and first render agree.
  const [view, setView] = useState<ListView>("list");
  useEffect(() => {
    if (window.localStorage.getItem(VIEW_KEY) === "grid") setView("grid");
  }, []);
  const pickView = (next: ListView) => {
    setView(next);
    window.localStorage.setItem(VIEW_KEY, next);
  };
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  // 'all', or a channel and a trigger key ('instagram:ig_comment'): the filter lists each channel's triggers.
  const [triggerFilter, setTriggerFilter] = useState<string>("all");
  const [folderFilter, setFolderFilter] = useState<FolderFilter>("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<AutomationItem | null>(null);
  const [moving, setMoving] = useState<FlowRow | null>(null);
  const [renaming, setRenaming] = useState<AutomationItem | null>(null);
  // V1 P3 row 10b: Rules into Flows (AUTOMATION_RULES_INTO_FLOWS_ENABLED). Off: none of this shows.
  const rulesIntoFlows = useRulesIntoFlows();
  const [copyingRule, setCopyingRule] = useState<CopyToFlowRule | null>(null);
  const hideRulesTab = kind === "rule" && rulesTabHidden(rulesIntoFlows);
  useEffect(() => {
    // The Rules tab is hidden for a workspace with no rules: an old link opens My Automations.
    if (hideRulesTab) router.replace("/automation");
  }, [hideRulesTab, router]);
  const [folderDialog, setFolderDialog] = useState<{ mode: "create" } | { mode: "rename"; folder: FolderRow } | null>(null);
  const editorPath = (id: string, section: Channel = createChannel) => channelPath(section, "flows", id);

  const allItems = useMemo(() => automationItems(flows, rules, sequences), [flows, rules, sequences]);
  // A tab holds its own kind only, so its counts, filters and empty state are about that kind.
  const items = useMemo(() => (kind ? allItems.filter((item) => item.kind === kind) : allItems), [allItems, kind]);
  // Folders belong to one channel: the channel's own list, or the unified list while one channel is picked.
  const folderChannel: Channel | null = !unified ? channel : channelFilter !== "all" ? channelFilter : null;
  const foldersOn = folderChannel !== null && (kind === undefined || kind === "flow");
  const chosenTrigger = parseTriggerFilter(triggerFilter);
  // A pasted post link is searched on Instagram, not in the names.
  const postLink = tools && flowKind && instagramOn && canCreate && postLinkCode(query) ? query.trim() : null;
  const postAccounts = instagram.state === "ready" ? igAccounts.filter((account) => account.status !== "disconnected") : null;
  const { search: postSearch, retry: retryPostSearch } = usePostSearch(postLink, postAccounts);
  const visibleItems = useMemo(
    () => items.filter((item) => itemMatches(item, {
      kind: kindTab, status: statusFilter, trigger: chosenTrigger?.key ?? "all", folder: folderFilter, query,
      channel: chosenTrigger?.channel ?? channelFilter,
    // Archived flows are the Trash: they show only when the Trash (the Archived status) is picked.
    }) && (statusFilter === "archived" || item.status !== "archived")),
    [items, kindTab, statusFilter, chosenTrigger?.key, chosenTrigger?.channel, folderFilter, query, channelFilter],
  );
  // The trigger filter's choices, grouped by channel (only the channel filter's, while one is chosen).
  const triggerChoices = useMemo(() => {
    const byChannel = triggerOptions(items);
    const channels = (unified ? enabledChannels : [channel as Channel]).filter((c) => channelFilter === "all" || c === channelFilter);
    return channels.flatMap((c) => byChannel[c].map((key) => ({ value: `${c}:${key}`, key, channel: c })));
  }, [items, unified, enabledChannels, channel, channelFilter]);
  // Found by a post link: what the server says listens on the post, whatever the filters are, chosen flows first.
  const fits = (item: AutomationItem) => (item.flow && postSearch?.flows[item.id]) || null;
  const shownItems = postLink
    ? items.filter((item) => item.status !== "archived" && fits(item)).sort((a, b) => Number(fits(a) === "every") - Number(fits(b) === "every"))
    : visibleItems.filter((item) => !starred || statusFilter === "archived" || starred.has(item.id) || favourites.has(item.id));
  const folderName = useMemo(() => new Map(folders.map((folder) => [folder.id, folder.name])), [folders]);
  const filtered = query.trim() !== "" || statusFilter !== "all" || triggerFilter !== "all" || folderFilter !== "all"
    || channelFilter !== "all" || (!kind && kindTab !== "all") || starred !== null;

  const loadFolders = useCallback(async () => {
    // Folders belong to one channel; with every channel shown there are none.
    if (!folderChannel) { setFolders([]); return; }
    try {
      const res = await authFetch(`/api/flows/folders?channel=${folderChannel}`, { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as { folders?: FolderRow[] };
      setFolders(json.folders ?? []);
    } catch {
      // Folders are an aid: the list still works without them.
    }
  }, [folderChannel]);

  // Picking one channel in the unified list loads that channel's folders.
  useEffect(() => {
    if (unified) void loadFolders();
  }, [unified, loadFolders]);

  const loadRules = useCallback(async () => {
    // The unified list holds the channels' rules too; a failure leaves them out (the flows still list).
    if (!unified) return;
    try {
      const res = await authFetch("/api/automations", { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as { automations?: RuleRow[] };
      setRules(json.automations ?? []);
    } catch {
      // Rules stay reachable from their channel pages.
    }
  }, [unified]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [flowsRes, tmplRes, names] = await Promise.all([
          authFetch(channel === "all" ? "/api/flows" : `/api/flows?channel=${channel}`),
          authFetch(channel === "all" ? "/api/flows/templates" : `/api/flows/templates?channel=${channel}`),
          loadMemberNames(),
          loadFolders(),
          loadRules(),
        ]);
        if (!cancelled) setMemberNames(names);
        if (!flowsRes.ok) {
          throw new Error(`Failed to load flows: ${flowsRes.status}`);
        }
        const flowsJson = (await flowsRes.json()) as { flows: FlowRow[] };
        if (!cancelled) {
          setFlows(flowsJson.flows ?? []);
          setLoadError(false);
        }
        // Templates endpoint is forward-looking — if it 404s on an
        // older deployment, gracefully fall through.
        if (tmplRes.ok) {
          const tmplJson = (await tmplRes.json()) as {
            templates: TemplateSummary[];
          };
          if (!cancelled) setTemplates(tmplJson.templates ?? []);
        }
      } catch (err) {
        if (!cancelled) {
          console.error(err);
          setLoadError(true);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `t` is stable for the page's locale; reload only when the section changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel, retryToken]);

  // Sequences list here: WhatsApp ones always, Instagram ones while Instagram is on (the API leaves them out while it is off).
  useEffect(() => {
    if (!unified) return;
    let live = true;
    sequenceApi.list().then((rows) => { if (live) setSequences(rows as SequenceRow[]); }, () => {});
    return () => { live = false; };
  }, [instagramOn, unified]);

  /** Files a just-made flow in the folder picked in the rail (when it is on that folder's channel). */
  async function fileInPickedFolder(flowId: string, section: Channel) {
    const folderId = newAutomationFolder({ foldersOn, folderFilter, folderChannel, channel: section });
    if (!folderId) return;
    const res = await authFetch(`/api/flows/${flowId}/folder`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder_id: folderId }),
    }).catch(() => null);
    // The flow is made either way; only the filing failed.
    if (!res?.ok) toast.error(tFolders("fileFailed", { name: folderName.get(folderId) ?? "" }));
  }

  async function createFlow(name: string, section: Channel) {
    const res = await authFetch("/api/flows", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, trigger_type: "keyword", trigger_config: { keywords: [] }, channel_scope: section }),
    });
    if (!res.ok) throw new Error(await errorText(res, t("createError")));
    const json = (await res.json()) as { flow: FlowRow };
    await fileInPickedFolder(json.flow.id, section);
    router.push(editorPath(json.flow.id, section));
  }

  async function createRule(name: string, section: Channel) {
    // A draft rule (off); its builder picks the trigger and steps. New contact is the prototype's starting trigger.
    const res = await authFetch("/api/automations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, channel: section, trigger_type: "new_contact_created", trigger_config: {}, is_active: false }),
    });
    if (!res.ok) throw new Error(await errorText(res, tList("createRuleError")));
    const json = (await res.json()) as { automation?: { id: string } };
    if (!json.automation?.id) throw new Error(tList("createRuleError"));
    router.push(channelPath(section, "automations", json.automation.id));
  }

  async function handleCreateNew(input: NewAutomationInput) {
    setCreating(true);
    try {
      if (input.kind === "flow") await createFlow(input.name, input.channel);
      else if (input.kind === "rule") await createRule(input.name, input.channel);
      else {
        try {
          const sequence = await sequenceApi.create(input.name, input.channel === "whatsapp" ? "whatsapp" : "instagram");
          router.push(sequencePath(sequence.channel, sequence.id));
        } catch (error) {
          throw new Error(tSeq(`errors.${sequenceErrorKey(error)}`));
        }
      }
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t("createError"));
    } finally {
      setCreating(false);
    }
  }

  async function handleUseTemplate(slug: string, section: Channel) {
    setCreating(true);
    try {
      const res = await authFetch("/api/flows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ template_slug: slug, channel_scope: section }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error ?? t("cloneFailedStatus", { status: res.status }));
      }
      const json = (await res.json()) as { flow: FlowRow };
      await fileInPickedFolder(json.flow.id, section);
      setCreateOpen(false);
      router.push(editorPath(json.flow.id, section));
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("cloneError");
      toast.error(msg);
    } finally {
      setCreating(false);
    }
  }

  function openItem(item: AutomationItem) {
    // An Instagram comment or story-reply flow may have a guided setup's shape: the setup reads it and
    // shows its answers, or sends anything it can't show on to the flow builder (?edit=, the sheet below).
    const guided = item.kind === "flow" && canCreate && item.channel === "instagram" && !!item.flow &&
      (item.flow.trigger_type === "ig_comment" || item.flow.trigger_type === "ig_story_reply") &&
      !(Array.isArray(item.flow.extra_triggers) && item.flow.extra_triggers.length);
    if (guided) openGuided({ editId: item.id });
    else if (item.kind === "flow") router.push(editorPath(item.id, sectionOf(item)));
    else if (item.kind === "rule") router.push(channelPath(sectionOf(item), "automations", item.id));
    else router.push(sequencePath(item.channel, item.id));
  }

  async function handleDuplicate(item: AutomationItem) {
    setBusyKey(item.key);
    try {
      if (item.kind === "rule") {
        const error = await duplicateRule(item);
        if (error !== null) { toast.error(error || tList("duplicateRuleError")); return; }
        toast.success(t("duplicateSuccess", { name: item.name }));
        await loadRules();
        return;
      }
      // The copy belongs to this section (a legacy 'any' flow's copy too).
      const res = await authFetch(`/api/flows/${item.id}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel_scope: sectionOf(item) }),
      });
      const json = (await res.json().catch(() => ({}))) as { flow?: FlowRow; error?: string };
      if (!res.ok || !json.flow) throw new Error(json.error ?? t("duplicateError"));
      toast.success(t("duplicateSuccess", { name: json.flow.name }));
      router.push(editorPath(json.flow.id, sectionOf(item)));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("duplicateError"));
    } finally {
      setBusyKey(null);
    }
  }

  /** ManyChat's "Convert channels": a draft copy of a one-channel flow on the other channel. */
  const otherChannel = (item: AutomationItem): Channel | null =>
    item.channel === "whatsapp" ? "instagram" : item.channel === "instagram" ? "whatsapp" : null;
  // The copy keeps every trigger the other channel offers and reports the rest (the duplicate
  // route); steps that channel lacks keep the copy a draft. Any one-channel flow can be copied.
  const canConvert = (item: AutomationItem) => {
    const other = otherChannel(item);
    return item.kind === "flow" && !!item.flow && canCreate && other !== null && enabledChannels.includes(other);
  };

  async function handleConvert(item: AutomationItem) {
    const target = otherChannel(item);
    if (!target) return;
    setBusyKey(item.key);
    try {
      const res = await authFetch(`/api/flows/${item.id}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel_scope: target }),
      });
      const json = (await res.json().catch(() => ({}))) as { flow?: FlowRow; error?: string; issues?: unknown; dropped_triggers?: unknown };
      if (!res.ok || !json.flow) throw new Error(json.error ?? t("duplicateError"));
      const channel = tChannelName(target);
      const title = tList("converted", { name: json.flow.name, channel });
      // What the copy left behind: triggers the channel lacks, and steps to replace before it can go live.
      const notice = channelCopyNotice(json.issues, json.dropped_triggers);
      const notes = [
        ...(notice.dropped.length > 0 ? [tList("convertedDropped", { channel, triggers: notice.dropped.map((type) => { const key = triggerTitleKey(type, target); return key ? tBuilder(key) : type; }).join(", ") })] : []),
        ...(notice.blocking > 0 ? [tList("convertedBlocking", { count: notice.blocking })] : []),
        ...(notice.product ? [tList("convertedProduct")] : []),
      ];
      if (notes.length > 0) toast.warning(title, { description: notes.join(" "), duration: 12000 });
      else toast.success(title);
      router.push(editorPath(json.flow.id, target));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("duplicateError"));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSplit(item: AutomationItem) {
    setBusyKey(item.key);
    try {
      const ids = await splitFlow(item.id);
      if (!ids) {
        toast.error(tSection("splitFailed"));
        return;
      }
      toast.success(tSection("splitDone"));
      const section = unified ? "whatsapp" : channel;
      router.push(editorPath(ids[section], section));
    } finally {
      setBusyKey(null);
    }
  }

  /** Writes a row's new status into its source list. */
  function applyStatus(item: AutomationItem, status: ItemStatus) {
    if (item.kind === "flow") {
      const next: FlowRow["status"] = status === "testing" ? "draft" : status;
      setFlows((prev) => prev.map((f) => (f.id === item.id ? { ...f, status: next } : f)));
    } else if (item.kind === "rule") {
      setRules((prev) => prev.map((r) => (r.id === item.id ? { ...r, is_active: status === "active" } : r)));
    } else {
      setSequences((prev) => prev.map((s) => (s.id === item.id ? { ...s, status: status === "active" ? "active" : "paused" } : s)));
    }
  }

  /** The Live switch: goes live through the server's checks, or stops new starts. */
  async function toggleLive(item: AutomationItem, on: boolean) {
    setBusyKey(item.key);
    try {
      const result = await setLive(item, on);
      if (result.ok) {
        applyStatus(item, result.status);
        toast.success(on ? tList("liveOn", { name: item.name }) : tList("liveOff", { name: item.name }));
      } else if (result.problems > 0) {
        toast.error(tList("hasProblems", { name: item.name, count: result.problems }), {
          action: { label: tList("openToFix"), onClick: () => openItem(item) },
        });
      } else {
        toast.error(("error" in result && result.error) || tList("liveError"));
      }
    } catch {
      toast.error(tList("liveError"));
    } finally {
      setBusyKey(null);
    }
  }

  async function saveRename(item: AutomationItem, name: string) {
    // A network failure keeps the dialog open with the same message as a refusal.
    const error = await rename(item, name).catch(() => "");
    if (error !== null) {
      toast.error(error || tList("rename.error"));
      return;
    }
    if (item.kind === "flow") setFlows((prev) => prev.map((f) => (f.id === item.id ? { ...f, name } : f)));
    else if (item.kind === "rule") setRules((prev) => prev.map((r) => (r.id === item.id ? { ...r, name } : r)));
    else setSequences((prev) => prev.map((s) => (s.id === item.id ? { ...s, name } : s)));
    setRenaming(null);
    toast.success(tList("rename.done"));
  }

  async function setFlowStatus(flow: FlowRow, status: "archived" | "draft"): Promise<boolean> {
    const res = await authFetch(`/api/flows/${flow.id}/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    if (!res.ok) {
      toast.error(await errorText(res, t("deleteError")));
      return false;
    }
    // The server decides the resulting state: a restored flow that was ever live comes back stopped (paused).
    const json = (await res.json().catch(() => null)) as { flow?: Partial<FlowRow> } | null;
    const next = json?.flow?.status ?? status;
    setFlows((prev) => prev.map((f) => (f.id === flow.id ? { ...f, status: next } : f)));
    return true;
  }

  /** Stars or unstars at once; a refusal puts the star back and says why. */
  async function toggleFavourite(flowId: string, favourite: boolean) {
    const mark = (on: boolean) => tools?.setSettings((current) => ({ ...current,
      favourite_flows: [...current.favourite_flows.filter((id) => id !== flowId), ...(on ? [flowId] : [])] }));
    mark(favourite);
    const answer = await putFlowTools("favourites", { flow_id: flowId, favourite });
    if (answer.ok) return;
    mark(!favourite);
    toast.error(tManage(`errors.${answer.error}`));
  }

  /**
   * A flow that was ever live is archived (restorable); a draft or an archived
   * flow is deleted. A rule is deleted; a sequence is archived.
   */
  async function confirmDelete(item: AutomationItem) {
    setBusyKey(item.key);
    try {
      if (item.kind !== "flow") {
        const error = await removeItem(item);
        if (error !== null) {
          toast.error(error || tList("deleteError"));
          return;
        }
        if (item.kind === "rule") setRules((prev) => prev.filter((r) => r.id !== item.id));
        else setSequences((prev) => prev.filter((s) => s.id !== item.id));
        toast.success(item.kind === "rule" ? tList("ruleDeleted") : tList("sequenceArchived"));
        return;
      }
      const flow = item.flow!;
      if (flow.published_version_id && flow.status !== "archived") {
        if (await setFlowStatus(flow, "archived")) toast.success(tRow("archivedDone"));
        return;
      }
      const res = await authFetch(`/api/flows/${flow.id}`, { method: "DELETE" });
      if (!res.ok) {
        toast.error(await errorText(res, t("deleteError")));
        return;
      }
      setFlows((prev) => prev.filter((f) => f.id !== flow.id));
      toast.success(t("deleteSuccess"));
      void loadFolders();
    } catch (err) {
      console.error(err);
      toast.error(t("deleteError"));
    } finally {
      setBusyKey(null);
      setDeleting(null);
    }
  }

  async function handleRestore(item: AutomationItem) {
    setBusyKey(item.key);
    try {
      if (item.flow && (await setFlowStatus(item.flow, "draft"))) toast.success(tRow("restored"));
    } finally {
      setBusyKey(null);
    }
  }

  async function moveFlow(flow: FlowRow, folderId: string | null) {
    const res = await authFetch(`/api/flows/${flow.id}/folder`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder_id: folderId }),
    });
    if (!res.ok) {
      toast.error(await errorText(res, tFolders("saveFailed")));
      return;
    }
    setFlows((prev) => prev.map((f) => (f.id === flow.id ? { ...f, folder_id: folderId } : f)));
    toast.success(folderId ? tFolders("moved", { name: folderName.get(folderId) ?? "" }) : tFolders("movedTop"));
    setMoving(null);
    void loadFolders();
  }

  async function saveFolder(name: string) {
    if (!folderDialog) return;
    const res = folderDialog.mode === "create"
      ? await authFetch("/api/flows/folders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ channel: folderChannel, name }),
        })
      : await authFetch(`/api/flows/folders/${folderDialog.folder.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
    if (!res.ok) {
      toast.error(await errorText(res, tFolders("saveFailed")));
      return;
    }
    setFolderDialog(null);
    await loadFolders();
  }

  async function deleteFolder(folder: FolderRow) {
    if (!(await confirm({ title: tFolders("deleteConfirm", { name: folder.name }), confirmLabel: tFolders("delete"), destructive: true }))) return;
    const res = await authFetch(`/api/flows/folders/${folder.id}`, { method: "DELETE" });
    if (!res.ok) {
      toast.error(await errorText(res, tFolders("saveFailed")));
      return;
    }
    // Its flows move to the top level (the database sets folder_id to NULL).
    setFlows((prev) => prev.map((f) => (f.folder_id === folder.id ? { ...f, folder_id: null } : f)));
    if (folderFilter === folder.id) setFolderFilter("all");
    await loadFolders();
  }

  const clearFilters = () => {
    setQuery("");
    setStatusFilter("all");
    setTriggerFilter("all");
    setFolderFilter("all");
    setChannelFilter("all");
    setKindTab(kind ?? "all");
    setStarred(null);
  };

  if (loading) {
    return <PageLoading />;
  }

  if (loadError) {
    return (
      <InlineError
        message={t("loadError")}
        onRetry={() => {
          setLoading(true);
          setRetryToken((n) => n + 1);
        }}
      />
    );
  }

  const statusLabel = (status: StatusFilter) =>
    status === "all" ? tList("anyStatus") : status === "testing" ? t("statusTesting") : tRow(`status.${STATUS_KEY[status]}`);
  const kindLabel = (kind: KindTab) => (kind === "all" ? t("filterAll") : tList(`tabs.${kind}`));
  const empty = items.length === 0 && folders.length === 0;

  const pageTitle = kind ? tList(`pages.${kind}.title`) : unified ? t("unifiedTitle") : tSection(channel === "instagram" ? "instagramTitle" : "whatsappTitle");
  const moreActions = [
    ...(foldersOn && canCreate ? [{ label: tFolders("new"), icon: FolderPlus, onSelect: () => setFolderDialog({ mode: "create" as const }) }] : []),
    ...(tools && admin && flowKind ? [{ label: tManage("order.open"), icon: ListOrdered, onSelect: () => setOrdering({ channel: folderChannel ?? undefined }) }] : []),
    ...(files && admin && flowKind && items.some((item) => item.flow && item.status !== "archived") ? [{ label: tFile("save.open"), icon: FileDown, onSelect: () => setSavingFile([]) }] : []),
    ...(files && canCreate && flowKind ? [{ label: tFile("load.open"), icon: FileUp, onSelect: () => setLoadingFile(true) }] : []),
    // ManyChat's Trash: deleted flows that were live wait here and can be restored.
    ...(kind === undefined || kind === "flow" ? [{ label: tList("trash"), icon: Trash2, onSelect: () => setStatusFilter("archived") }] : []),
  ];
  // The folder column has its own menus on desktop; on a phone the picked folder is renamed or deleted from More.
  const pickedFolder = foldersOn && canCreate ? folders.find((folder) => folder.id === folderFilter) : undefined;
  // Desktop: New sits at the header's right like the Inbox's New message (see header-slot.tsx).
  const inHeader = headerActions ? "lg:hidden" : undefined;
  const inTrash = statusFilter === "archived";
  // Only a folder is picked and it holds nothing: offer to make one there instead of "clear the filters".
  const emptyFolder = isEmptyFolderView({
    folderId: folderChannel ? newAutomationFolder({ foldersOn, folderFilter, folderChannel, channel: folderChannel }) : null,
    query, statusFilter, triggerFilter, kindTab,
  }) && !starred;
  const channelCount = (value: "all" | Channel) =>
    items.filter((item) => item.status !== "archived" && itemMatches(item, { kind: kindTab, status: "all", trigger: "all", folder: "all", query: "", channel: value })).length;
  const pickChannel = (value: "all" | Channel) => {
    setChannelFilter(value); setFolderFilter("all"); setTriggerFilter("all"); setStarred(null);
    if (inTrash) setStatusFilter("all");
  };
  const railEntries: RailEntry[] = [
    { key: "all", label: kind && kind !== "flow" ? pageTitle : tFolders("all"), icon: Layers, count: channelCount("all"),
      selected: !inTrash && !starred && channelFilter === "all" && folderFilter === "all", onPick: () => pickChannel("all") },
    ...(unified && enabledChannels.length > 1 ? enabledChannels.map((value) => ({
      key: value, label: tChannelName(value), icon: value, count: channelCount(value),
      selected: !inTrash && !starred && channelFilter === value && folderFilter === "all", onPick: () => pickChannel(value),
    })) : []),
    ...(tools && flowKind ? [{
      key: "favourites", label: tManage("favourites.label"), icon: Star, count: items.filter((item) => item.status !== "archived" && favourites.has(item.id)).length,
      selected: !inTrash && starred !== null, onPick: () => { pickChannel("all"); setStarred(new Set(favourites)); },
    }] : []),
    ...(kind === undefined || kind === "flow" ? [{
      key: "trash", label: tList("trash"), icon: Trash2, count: items.filter((item) => item.status === "archived").length,
      selected: inTrash, onPick: () => setStatusFilter("archived"),
    }] : []),
    // While a post link is searched no filter counts, so none shows as picked, and picking one ends the search.
  ].map((entry) => (postLink ? { ...entry, selected: false, onPick: () => { setQuery(""); entry.onPick(); } } : entry));
  // Filters panel: what is picked, as removable chips. Channel and folder are also the rail's (desktop), so their chips show below xl only.
  const pickedTrigger = triggerChoices.find((choice) => choice.value === triggerFilter);
  const pickedChips: Array<{ key: string; label: string; clear: () => void; testId?: string; railToo?: boolean }> = [
    ...(!kind && kindTab !== "all" ? [{ key: "kind", label: kindLabel(kindTab), clear: () => setKindTab("all"), testId: "kind-filter" }] : []),
    ...(channelFilter !== "all" ? [{ key: "channel", label: tChannelName(channelFilter), clear: () => { setChannelFilter("all"); setFolderFilter("all"); setTriggerFilter("all"); }, railToo: !starred }] : []),
    ...(foldersOn && folderFilter !== "all" ? [{
      key: "folder", label: folderFilter === "none" ? tFolders("noFolder") : folderName.get(folderFilter) ?? tFolders("filterLabel"),
      clear: () => setFolderFilter("all"), railToo: !starred,
    }] : []),
    ...(starred && !inTrash ? [{ key: "favourites", label: tManage("favourites.label"), clear: () => setStarred(null), railToo: true }] : []),
    ...(!inTrash && statusFilter !== "all" ? [{ key: "status", label: statusLabel(statusFilter), clear: () => setStatusFilter("all") }] : []),
    ...(pickedTrigger ? [{ key: "trigger", label: triggerKeyLabel(pickedTrigger.key, tRow, tRules, tList), clear: () => setTriggerFilter("all") }] : []),
  ];
  const filterCount = pickedChips.length;
  const onlyRailChips = pickedChips.every((chip) => chip.railToo);
  const clearPicked = () => {
    setStatusFilter(inTrash ? "archived" : "all");
    setTriggerFilter("all");
    setFolderFilter("all");
    setChannelFilter("all");
    setKindTab(kind ?? "all");
    setStarred(null);
  };
  const showRulesBanner = kind === "rule" && rulesIntoFlows.enabled;
  const searchWords = kind ? tList(`pages.${kind}.search`) : unified ? tList("searchPlaceholder") : t("searchPlaceholder");
  const searchBox = (wide: string) => (
    <div className={cn("relative shrink-0", wide)}>
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={searchWords}
        aria-label={searchWords}
        className="border-border h-8 rounded-lg bg-muted! pl-8 text-[13px] shadow-none focus:border-primary/40 focus-visible:border-primary/50"
      />
    </div>
  );
  const newButton = (labelClass: string) => (
    <GatedButton
      canAct={canCreate}
      gateReason={tGate("reasons.createFlows")}
      onClick={() => setCreateOpen(true)}
      className="h-8 shrink-0 rounded-lg px-3 text-[13px]"
    >
      <Plus className="h-4 w-4" />
      <span className={labelClass}>{t("newFlow")}</span>
    </GatedButton>
  );

  const list = (
    // Laid out like the Inbox: a slim filter bar under the app header (the header's tabs name the page),
    // then the list filling the page edge to edge and scrolling under its sticky column header.
    <div data-support-area="automation.list" className="studio-fill flex min-h-0 min-w-0 flex-1 flex-col" data-testid="automation-page">
      <h1 className="sr-only">{pageTitle}</h1>
      <div className="flex min-h-0 flex-1">
      {!empty && (
        // display:contents, so the page-note marker adds no box around the rail.
        <div data-support-area="automation.list.folders" className="contents">
        <AutomationRail
          entries={railEntries}
          folders={foldersOn ? folders : null}
          folderActive={postLink ? "all" : folderFilter}
          onPickFolder={(value) => { if (postLink) setQuery(""); setFolderFilter(value); setStarred(null); if (inTrash) setStatusFilter("all"); }}
          canEdit={canCreate}
          onNew={() => setFolderDialog({ mode: "create" })}
          onRename={(folder) => setFolderDialog({ mode: "rename", folder })}
          onDelete={(folder) => void deleteFolder(folder)}
        />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
      <KeywordRepliesOffBar tools={tools} />
      {showRulesBanner && <RulesMovingBanner canAct={canCreate} />}
      <div data-tuck="" data-support-area="automation.list.toolbar" className="border-border bg-card flex shrink-0 items-center gap-2 border-b px-4 py-2">
        {/* Only the filters scroll sideways on a phone; More and New stay in reach. */}
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto [scrollbar-width:none]">
        {!empty && (
          <>
            {searchBox("min-w-0 flex-1 sm:w-60 sm:flex-none")}
            {/* One Filters button: every filter in one panel; what is picked shows as chips under the bar. */}
            <Popover>
              <PopoverTrigger data-testid="filters-button"
                aria-label={filterCount > 0 ? `${tList("filters")} (${filterCount})` : tList("filters")}
                className={cn("inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary",
                  filterCount > 0 ? "border-transparent bg-primary/10 font-semibold text-primary hover:bg-primary/15" : "border-border text-foreground hover:bg-muted")}>
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
                <span className="sr-only sm:not-sr-only">{tList("filters")}</span>
                {filterCount > 0 && <span className="rounded-full bg-primary px-1.5 text-xs font-semibold tabular-nums text-primary-foreground">{filterCount}</span>}
              </PopoverTrigger>
              <PopoverContent align="start" className="w-[min(20rem,calc(100vw-1.5rem))] gap-3 rounded-xl p-3" data-testid="filters-panel">
                <p className="text-sm font-semibold text-foreground">{tList("filters")}</p>
                {unified && enabledChannels.length > 1 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-muted-foreground">{t("channelFilterLabel")}</p>
                    <div role="group" aria-label={t("channelFilterLabel")} className="flex flex-wrap gap-1" data-testid="channel-filter">
                      {(["all", ...enabledChannels] as const).map((value) => (
                        <FolderChip key={value} active={channelFilter === value} onClick={() => { setChannelFilter(value); setTriggerFilter("all"); setFolderFilter("all"); }}
                          label={value === "all" ? t("allChannels") : tChannelName(value)} />
                      ))}
                    </div>
                  </div>
                )}
                {!inTrash && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-muted-foreground">{tList("statusColumn")}</p>
                    {/* Trash has its own place (the rail; More on a phone), so the filter doesn't offer Archived. */}
                    <div role="group" aria-label={t("statusFilterLabel")} className="flex flex-wrap gap-1" data-testid="status-filter">
                      {STATUS_FILTERS.filter((status) => status !== "archived").map((status) => (
                        <FolderChip key={status} active={statusFilter === status} onClick={() => setStatusFilter(status)} label={statusLabel(status)} />
                      ))}
                    </div>
                  </div>
                )}
                {tools && flowKind && !inTrash && (
                  <div className="flex">
                    <FolderChip active={starred !== null} onClick={() => setStarred(starred ? null : new Set(favourites))} label={tManage("favourites.label")} />
                  </div>
                )}
                {foldersOn && folders.length > 0 && (
                  <label className="block space-y-1.5">
                    <span className="block text-xs font-medium text-muted-foreground">{tFolders("filterLabel")}</span>
                    <OptionSelect
                      size="sm"
                      aria-label={tFolders("filterLabel")}
                      value={folderFilter}
                      onValueChange={setFolderFilter}
                      className={cn(FILTER_SELECT, "w-full")}
                      contentClassName={FILTER_LIST}
                      options={[
                        { value: "all", label: tFolders("all") },
                        { value: "none", label: tFolders("noFolder") },
                        ...folders.map((folder) => ({ value: folder.id, label: folder.name })),
                      ]}
                    />
                  </label>
                )}
                {triggerChoices.length > 0 && kind !== "sequence" && (
                  <label className="block space-y-1.5">
                    <span className="block text-xs font-medium text-muted-foreground">{tRow("triggerFilter")}</span>
                    <OptionSelect
                      size="sm"
                      aria-label={tRow("triggerFilter")}
                      value={triggerChoices.some((choice) => choice.value === triggerFilter) ? triggerFilter : "all"}
                      onValueChange={setTriggerFilter}
                      className={cn(FILTER_SELECT, "w-full")}
                      contentClassName={FILTER_LIST}
                      options={[
                        { value: "all", label: tRow("anyTrigger") },
                        ...triggerChoices.map((choice) => ({
                          value: choice.value, label: triggerKeyLabel(choice.key, tRow, tRules, tList), group: tChannelName(choice.channel),
                        })),
                      ]}
                    />
                  </label>
                )}
                {filterCount > 0 && (
                  <Button variant="ghost" size="sm" className="self-start" onClick={clearPicked}>{tList("clearFilters")}</Button>
                )}
              </PopoverContent>
            </Popover>
          </>
        )}
        </div>
        {!empty && (
          <div role="radiogroup" aria-label={tList("viewLabel")} className="relative hidden shrink-0 gap-0.5 rounded-lg bg-muted p-[3px] sm:inline-flex" data-testid="view-toggle">
            <SlidingPill />
            {([["list", ListIcon, tList("listView")], ["grid", LayoutGrid, tList("gridView")]] as const).map(([value, Icon, label]) => (
              <button key={value} type="button" role="radio" aria-checked={view === value} aria-label={label} title={label}
                onClick={() => pickView(value)}
                className={cn("inline-flex size-[26px] items-center justify-center rounded-md transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-primary",
                  view === value ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                <Icon className="size-3.5" aria-hidden />
              </button>
            ))}
          </div>
        )}
        {!empty && tools && admin && flowKind && (
          <Button variant="outline" size="sm" className="shrink-0 max-sm:hidden" onClick={() => setOrdering({ channel: folderChannel ?? undefined })} data-testid="flow-order-open">
            <ListOrdered className="size-4" aria-hidden />{tManage("order.open")}
          </Button>
        )}
        {(kind === "flow" || kind === "rule") && <HealthLink className={cn(moreActions.length > 0 && "max-sm:hidden")} />}
        {moreActions.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger aria-label={tUi("more")}
              className={cn(!empty && !(files && flowKind && canCreate) && "xl:hidden", "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary")}>
              <MoreHorizontal className="h-4 w-4" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-48">
              {(kind === "flow" || kind === "rule") && <HealthMenuItem className="sm:hidden" />}
              {moreActions.map((action) => (
                <DropdownMenuItem key={action.label} onClick={action.onSelect}>
                  <action.icon className="h-3.5 w-3.5" />
                  {action.label}
                </DropdownMenuItem>
              ))}
              {pickedFolder && (
                <>
                  <DropdownMenuItem className="xl:hidden" onClick={() => setFolderDialog({ mode: "rename", folder: pickedFolder })}>
                    <Pencil className="h-3.5 w-3.5" />
                    {tFolders("rename")}
                  </DropdownMenuItem>
                  <DropdownMenuItem className="xl:hidden" variant="destructive" onClick={() => void deleteFolder(pickedFolder)}>
                    <Trash2 className="h-3.5 w-3.5" />
                    {tFolders("delete")}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <span className={cn("contents", inHeader)}>{newButton("sr-only sm:not-sr-only")}</span>
      </div>
      {!empty && !postLink && pickedChips.length > 0 && (
        // What the Filters panel picked, each one removable (a ?kind= link from a rule's Back button shows here too).
        <div data-tuck="" className={cn("border-border bg-card flex shrink-0 flex-wrap items-center gap-1.5 border-b px-4 py-2", onlyRailChips && "xl:hidden")} data-testid="active-filters">
          {pickedChips.map((chip) => (
            <button key={chip.key} type="button" onClick={chip.clear} data-testid={chip.testId}
              aria-label={tList("clearKind", { kind: chip.label })}
              className={cn("inline-flex h-8 max-w-full items-center gap-1 rounded-full bg-primary/10 px-3 text-[13px] font-semibold text-primary transition-colors duration-150 hover:bg-primary/15 focus-visible:outline-2 focus-visible:outline-primary", chip.railToo && "xl:hidden")}>
              <span className="truncate">{chip.label}</span>
              <X className="h-3.5 w-3.5 shrink-0" aria-hidden />
            </button>
          ))}
          {pickedChips.length > 1 && (
            <Button variant="ghost" size="sm" onClick={clearPicked}>{tList("clearFilters")}</Button>
          )}
        </div>
      )}
      {headerActions && createPortal(
        <>
          {newButton("sr-only xl:not-sr-only")}
        </>,
        headerActions,
      )}

      {empty ? (
        <div className="slim-scroll min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          <EmptyState onCreate={() => setCreateOpen(true)} canCreate={canCreate} t={t} />
        </div>
      ) : (
        <>
          {inTrash && !postLink && (kind === undefined || kind === "flow") && (
            <div className="border-border flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/60 px-4 py-1.5 text-[13px] text-muted-foreground sm:px-5" data-testid="trash-note">
              <span className="inline-flex items-center gap-2"><Trash2 className="h-4 w-4" aria-hidden />{tList("trashNote")}</span>
              <Button variant="ghost" size="sm" onClick={() => setStatusFilter("all")}>{tList("leaveTrash")}</Button>
            </div>
          )}

          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto">
          {postLink && <PostSearchNote search={postSearch} accounts={postAccounts} failed={instagram.state === "failed"} shown={shownItems.length}
            onRetry={instagram.state === "failed" ? instagram.retry : retryPostSearch} />}
          {postLink && !Object.keys(postSearch?.flows ?? {}).length ? null : shownItems.length === 0 && starred && !inTrash && favourites.size === 0 && !query.trim() ? (
            <div className="p-4 sm:p-6"><UiEmptyState icon={Star} title={tManage("favourites.empty")}
              action={<Button variant="outline" size="sm" onClick={clearFilters}>{tList("clearFilters")}</Button>} /></div>
          ) : shownItems.length === 0 && emptyFolder ? (
            <div className="p-4 sm:p-6" data-testid="empty-folder"><UiEmptyState
              icon={FolderOpen}
              title={tFolders("emptyTitle", { name: folderName.get(folderFilter) ?? "" })}
              body={tFolders("emptyBody")}
              action={canCreate ? (
                <Button size="sm" onClick={() => setCreateOpen(true)}><Plus className="h-4 w-4" />{tFolders("emptyCreate")}</Button>
              ) : undefined}
            /></div>
          ) : shownItems.length === 0 ? (
            <div className="p-4 sm:p-6"><UiEmptyState
              icon={inTrash && !query.trim() ? Trash2 : Search}
              title={statusFilter === "archived" && !query.trim() ? tList("trashEmpty") : unified ? tList("noMatches") : t("noMatches")}
              body={tools && flowKind && instagramOn && canCreate && !inTrash ? tManage("post.tip") : undefined}
              action={filtered && !(inTrash && !query.trim()) ? <Button variant="outline" size="sm" onClick={clearFilters}>{tList("clearFilters")}</Button> : undefined}
            /></div>
          ) : (
            <div>
              {/* The column headings belong to the list; the grid's cards label their own figures. */}
              <div className={cn("border-border bg-background/90 sticky top-0 z-10 hidden gap-3.5 border-b px-4 py-2 text-xs font-medium text-muted-foreground backdrop-blur", view === "list" && "lg:grid", kind === "sequence" ? SEQ_ROW_GRID : ROW_GRID)}>
                <span>{tRow("nameColumn")}</span>
                {/* Sequences read as ManyChat's: Messages, Subscribers, Open rate, CTR. */}
                <span>{kind === "sequence" ? tList("seqColumns.messages") : tList("startsWhen")}</span>
                <span>{tList("statusColumn")}</span>
                <span className="text-right">{kind === "sequence" ? tList("seqColumns.subscribers") : tRow("runs")}</span>
                {kind === "sequence" ? (
                  <>
                    <span className="whitespace-nowrap text-right">{tList("seqColumns.openRate")}</span>
                    <span className="text-right">{tRow("ctr")}</span>
                  </>
                ) : (
                  <>
                    <span className="text-right" title={tRow("ctrHelp")}>{tRow("ctr")}</span>
                    <span>{tList("modifiedColumn")}</span>
                  </>
                )}
                <span>{tList("liveColumn")}</span>
                <span className="sr-only">{tRow("actions")}</span>
              </div>
              <ul data-support-area="automation.list.items" className={view === "grid" ? "grid grid-cols-1 gap-3 p-3 sm:grid-cols-2 sm:p-4 xl:grid-cols-3 2xl:grid-cols-4" : "space-y-px px-2 py-1.5"}>
                {shownItems.map((item, index) => (
                  <Fragment key={item.key}>
                  {postLink && (index === 0 || fits(item) !== fits(shownItems[index - 1])) && (
                    <li className="col-span-full px-2 pt-2 pb-1"><h2 className="text-sm font-semibold text-foreground">{tManage(`post.${fits(item) ?? "every"}`)}</h2></li>
                  )}
                  <AutomationRow
                    favourite={tools && item.kind === "flow" && item.status !== "archived" ? favourites.has(item.id) : null}
                    onFavourite={(on) => void toggleFavourite(item.id, on)}
                    item={item}
                    folder={item.folderId ? folderName.get(item.folderId) ?? null : null}
                    owner={item.flow ? ownerLabel(item.flow) : null}
                    creator={item.creatorId ? creatorLabel(memberNames, item.creatorId) : null}
                    canCreate={canCreate}
                    busy={busyKey === item.key}
                    showChannel={unified}
                    grid={kind === "sequence" ? SEQ_ROW_GRID : ROW_GRID}
                    view={view}
                    onOpen={() => openItem(item)}
                    onToggleLive={(on) => void toggleLive(item, on)}
                    onRename={() => setRenaming(item)}
                    onDuplicate={item.kind === "sequence" ? undefined : () => void handleDuplicate(item)}
                    onSplit={item.channel === "any" ? () => void handleSplit(item) : undefined}
                    onDelete={() => setDeleting(item)}
                    onSaveFile={files && admin && item.flow && item.status !== "archived" ? () => setSavingFile([item.id]) : undefined}
                    onRestore={item.kind === "flow" && item.status === "archived" ? () => void handleRestore(item) : undefined}
                    onMove={foldersOn && item.flow ? () => setMoving(item.flow!) : undefined}
                    onConvert={canConvert(item) ? () => void handleConvert(item) : undefined}
                    onLogs={item.kind === "rule" ? () => router.push(channelPath(sectionOf(item), "automationLogs", item.id)) : undefined}
                    onCopyToFlow={item.kind === "rule" && item.rule && rulesIntoFlows.enabled && canCreate
                      ? () => setCopyingRule({ id: item.id, name: item.name, isActive: item.rule!.is_active }) : undefined}
                  />
                  </Fragment>
                ))}
              </ul>
            </div>
          )}
          </div>
        </>
      )}
      </div>
      </div>

      <NewAutomationDialog
        open={createOpen && canCreate}
        onOpenChange={setCreateOpen}
        channels={unified ? enabledChannels : [channel]}
        initialChannel={createChannel}
        preferLastChannel={unified && channelFilter === "all"}
        onlyKind={kind && kind !== "flow" ? kind : undefined}
        templates={templates}
        creating={creating}
        sequencesOn={instagramOn}
        onUseFlowTemplate={(slug, section) => void handleUseTemplate(slug, section)}
        onCreate={handleCreateNew}
        onAiCreated={async (id, aiChannel) => {
          await fileInPickedFolder(id, aiChannel);
          setCreateOpen(false);
          router.push(editorPath(id, aiChannel));
        }}
        onGuidedSetup={(wizard) => openGuided({ wizard })}
      />

      {unified && <GuidedSetupSheet request={guided} onClose={closeGuided} onCreated={(id) => fileInPickedFolder(id, "instagram")} />}

      <DeleteDialog item={deleting} busy={!!deleting && busyKey === deleting.key} onCancel={() => setDeleting(null)}
        onConfirm={(item) => void confirmDelete(item)} />
      <RenameDialog item={renaming} onCancel={() => setRenaming(null)} onSave={saveRename} />
      <CopyToFlowDialog rule={copyingRule} canTurnOff={canCreate} onClose={() => setCopyingRule(null)}
        onRuleTurnedOff={(id) => setRules((prev) => prev.map((r) => (r.id === id ? { ...r, is_active: false } : r)))} />
      <FlowOrderDialog request={ordering} onClose={() => setOrdering(null)} />
      {files && flowKind && <>
        <SaveFlowsDialog request={savingFile} onClose={() => setSavingFile(null)} onStale={() => setRetryToken((n) => n + 1)}
          flows={items.flatMap((item) => (item.flow && item.status !== "archived" ? [{ id: item.id, name: item.name, channel: item.channel }] : []))} />
        <LoadFlowsDialog open={loadingFile} onClose={() => setLoadingFile(false)} onLoaded={() => setRetryToken((n) => n + 1)} />
      </>}
      <MoveDialog flow={moving} folders={folders} onCancel={() => setMoving(null)} onMove={(flow, id) => void moveFlow(flow, id)} />
      <FolderNameDialog state={folderDialog} onCancel={() => setFolderDialog(null)} onSave={(name) => void saveFolder(name)} />
    </div>
  );

  return list;
}

/** What the search for a post link found. An account with a fault is named; the others were still searched. */
function PostSearchNote({ search, accounts, failed, shown, onRetry }: {
  search: PostSearch | null;
  /** Null while they load, and when that failed (`failed`). */
  accounts: readonly unknown[] | null;
  failed: boolean;
  shown: number;
  onRetry: () => void;
}) {
  const t = useTranslations("AutomationList.manage.post");
  const tUi = useTranslations("UiPrimitives");
  const box = useRef<HTMLDivElement>(null);
  const flows = Object.keys(search?.flows ?? {}).length;
  const silent = search ? search.failed.length + search.busy.length : 0;
  const lines = failed ? [t("accountsFailed")] : accounts?.length === 0 ? [t("noAccount")] : !search ? null : [
    ...search.failed.map(({ label }) => t("accountFailed", { account: label })),
    ...(search.busy.length > 0 ? [t("busy")] : []),
    ...(search.found ? (flows === 0 ? [t("none")] : []) : silent < search.asked ? [t("notFound")] : []),
  ];
  return (
    <div ref={box} tabIndex={-1} data-testid="post-search" className="px-4 text-[13px] text-foreground outline-none">
      <div role="status">
        {lines ? lines.map((line) => <p key={line} className="pt-3">{line}</p>)
          : <p className="flex items-center gap-2 pt-3"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("searching")}</p>}
        {shown > 0 && <p className="sr-only">{t("found", { count: shown })}</p>}
      </div>
      {(failed || silent > 0) && (
        // The button goes once every account has answered, so the focus waits on the box.
        <Button variant="outline" size="sm" className="mt-2" onClick={() => { box.current?.focus(); onRetry(); }}>{tUi("retry")}</Button>
      )}
    </div>
  );
}

const FILTER_SELECT = "w-auto max-w-full rounded-lg px-2.5 text-[13px] font-medium data-[size=sm]:h-8";
/** A filter's open list: at least the pill's width, wide enough for its longest choice. */
const FILTER_LIST = "w-max min-w-(--anchor-width) max-w-[min(20rem,calc(100vw-1rem))]";

/** The status words: Live, Stopped (paused), Draft, Archived (Testing has its own). */
const STATUS_KEY: Record<Exclude<ItemStatus, "testing">, "live" | "stopped" | "draft" | "archived"> = {
  active: "live", paused: "stopped", draft: "draft", archived: "archived",
};

/** The list's columns: name, starts when, status, runs, CTR, modified, live, menu (name, live and menu below lg). */
const ROW_GRID = "lg:grid-cols-[minmax(0,2.2fr)_minmax(0,1.6fr)_80px_56px_52px_88px_52px_34px]";
/** Sequences: Subscribers and Open rate need wider columns than Runs and CTR. */
const SEQ_ROW_GRID = "lg:grid-cols-[minmax(0,2.2fr)_minmax(0,1.6fr)_80px_80px_72px_52px_52px_34px]";

/** The status pill's colours: Live green, Testing blue, Stopped amber, Draft and Archived grey. */
const STATUS_TONE: Record<ItemStatus, string> = {
  active: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  testing: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
  paused: "bg-amber-500/14 text-amber-700 dark:text-amber-300",
  draft: "bg-muted text-muted-foreground",
  archived: "bg-muted text-muted-foreground",
};

function StatusPill({ status, label }: { status: ItemStatus; label: string }) {
  return (
    <span data-status={status} className={cn("inline-flex w-fit shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold", STATUS_TONE[status])}>
      {label}
    </span>
  );
}

/** One of the rail's main rows: every automation, a channel (its badge), or Trash. */
export type RailEntry = { key: string; label: string; icon: LucideIcon | Channel; count?: number; selected: boolean; onPick: () => void };

/**
 * The automation rail, laid out like the Inbox's folder rail (desktop xl+): every automation, each
 * channel and Trash, then the channel's folders on one soft card. It folds to icons. Keywords reuses it without folders.
 */
export function AutomationRail({ entries, folders = null, folderActive = "all", onPickFolder = () => {}, canEdit = false, onNew = () => {}, onRename = () => {}, onDelete = () => {} }: {
  entries: RailEntry[]; folders?: FolderRow[] | null; folderActive?: FolderFilter; onPickFolder?: (value: FolderFilter) => void;
  canEdit?: boolean; onNew?: () => void; onRename?: (folder: FolderRow) => void; onDelete?: (folder: FolderRow) => void;
}) {
  const tFolders = useTranslations("Flows.folders");
  const tRow = useTranslations("Flows.listRow");
  const [collapsed, setCollapsed] = useFolderColumnCollapsed();
  const [foldersOpen, setFoldersOpen] = useState(true);
  const toggle = "inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary";
  const icon = (entry: RailEntry, tinted: boolean) => typeof entry.icon === "string"
    ? <ChannelGlyph channel={entry.icon} className="size-4" />
    : <entry.icon className={cn("size-4 shrink-0", !tinted && "text-muted-foreground")} aria-hidden />;
  const named = (entry: RailEntry) => (entry.count !== undefined ? `${entry.label} (${entry.count})` : entry.label);
  const pickedFolder = folderActive !== "all";

  if (collapsed) {
    const square = (selected: boolean) => cn(
      "inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary",
      selected ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
    );
    return (
      // Folded: the main rows stay one click away as icons, the name in the tooltip.
      <nav aria-label={tFolders("railLabel")} data-folder-rail="collapsed" className="border-border bg-card hidden w-11 shrink-0 flex-col items-center border-r py-2 xl:flex">
        <ul className="flex w-full shrink-0 flex-col items-center gap-1">
          {entries.map((entry) => (
            <li key={entry.key}>
              <RailTip label={named(entry)}>
                <button type="button" aria-pressed={entry.selected} aria-label={named(entry)} onClick={entry.onPick} className={square(entry.selected)}>
                  {icon(entry, true)}
                </button>
              </RailTip>
            </li>
          ))}
        </ul>
        {folders && (
          <div className="border-border mt-2 flex w-full shrink-0 justify-center border-t pt-2">
            <RailTip label={tFolders("filterLabel")}>
              <button type="button" aria-label={tFolders("filterLabel")} onClick={() => { setFoldersOpen(true); setCollapsed(false); }} className={square(pickedFolder)}>
                <Folder className="size-4" aria-hidden />
              </button>
            </RailTip>
          </div>
        )}
        <div className="min-h-0 flex-1" />
        <RailTip label={tFolders("railExpand")}>
          <button type="button" onClick={() => setCollapsed(false)} aria-label={tFolders("railExpand")} className={toggle}>
            <ChevronsRight className="size-4" aria-hidden />
          </button>
        </RailTip>
      </nav>
    );
  }

  // Rows read like the Inbox's: a soft grey pick on the plain list, a white card pick inside the folder group.
  const row = (selected: boolean) => cn(
    "flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary",
    selected
      ? "bg-muted font-semibold text-foreground [[data-rail-group]_&]:bg-card [[data-rail-group]_&]:shadow-sm"
      : "text-foreground/85 hover:bg-muted/60 [[data-rail-group]_&]:hover:bg-card/70",
  );
  return (
    <nav aria-label={tFolders("railLabel")} data-folder-rail="" className="border-border bg-card hidden w-[200px] shrink-0 flex-col border-r xl:flex">
      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto p-2">
        <ul className="space-y-px">
          {entries.map((entry) => (
            <li key={entry.key}>
              <button type="button" aria-pressed={entry.selected} onClick={entry.onPick} className={row(entry.selected)} data-rail-entry={entry.key}>
                {icon(entry, false)}
                <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                {entry.count !== undefined && <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{entry.count}</span>}
              </button>
            </li>
          ))}
        </ul>
        {folders && (
          <div data-rail-group="" className="bg-muted/50 mt-3 rounded-xl p-1">
            <div className="relative">
              <button type="button" aria-expanded={foldersOpen} onClick={() => setFoldersOpen(!foldersOpen)}
                className={cn("hover:bg-card flex h-9 w-full items-center gap-2 rounded-lg px-1.5 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary",
                  canEdit && "pr-8", !foldersOpen && pickedFolder ? "text-primary font-semibold" : "text-foreground/85")}>
                <PanelIcon icon={Folder} tone="amber" />
                <span className="min-w-0 flex-1 truncate text-left">{tFolders("filterLabel")}</span>
                <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{folders.length}</span>
                <ChevronDown className={cn("text-muted-foreground size-3.5 shrink-0 transition-transform duration-150", !foldersOpen && "-rotate-90")} aria-hidden />
              </button>
              {canEdit && (
                <RailTip label={tFolders("new")}>
                  <button type="button" onClick={() => { setFoldersOpen(true); onNew(); }} aria-label={tFolders("new")}
                    className="text-muted-foreground hover:bg-muted hover:text-foreground absolute top-1/2 right-1 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary">
                    <Plus className="size-3.5" aria-hidden />
                  </button>
                </RailTip>
              )}
            </div>
            {foldersOpen && folders.length > 0 && (
              <ul className="space-y-px pb-1 pl-2">
                <li>
                  <button type="button" aria-pressed={folderActive === "none"} onClick={() => onPickFolder("none")} className={row(folderActive === "none")}>
                    <FolderOpen className="text-muted-foreground size-4 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{tFolders("noFolder")}</span>
                  </button>
                </li>
                {folders.map((folder) => (
                  <li key={folder.id} className="group/folder relative">
                    <button type="button" aria-pressed={folderActive === folder.id} onClick={() => onPickFolder(folder.id)} className={cn(row(folderActive === folder.id), canEdit && "pr-8")}>
                      <Folder className="text-muted-foreground size-4 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                      <span className={cn("text-muted-foreground shrink-0 text-xs tabular-nums", canEdit && "group-hover/folder:invisible group-focus-within/folder:invisible")}>{folder.flow_count}</span>
                    </button>
                    {canEdit && (
                      <DropdownMenu>
                        <DropdownMenuTrigger aria-label={`${tRow("actions")}: ${folder.name}`}
                          className="absolute right-1 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity duration-150 hover:bg-card hover:text-foreground focus-visible:opacity-100 group-hover/folder:opacity-100 data-[popup-open]:opacity-100">
                          <MoreHorizontal className="size-3.5" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start">
                          <DropdownMenuItem onClick={() => onRename(folder)}>
                            <Pencil className="h-3.5 w-3.5" />
                            {tFolders("rename")}
                          </DropdownMenuItem>
                          <DropdownMenuItem variant="destructive" onClick={() => onDelete(folder)}>
                            <Trash2 className="h-3.5 w-3.5" />
                            {tFolders("delete")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      <div className="border-border flex shrink-0 justify-end border-t px-2 py-1.5">
        <button type="button" onClick={() => setCollapsed(true)} aria-label={tFolders("railCollapse")} title={tFolders("railCollapse")} className={toggle}>
          <ChevronsLeft className="size-4" aria-hidden />
        </button>
      </div>
    </nav>
  );
}

const FOLDER_RAIL_KEY = "wacrm:automation:folder-rail-collapsed";
/** List or grid: the automation list's layout, remembered on this device. */
const VIEW_KEY = "wacrm:automation:view";
type ListView = "list" | "grid";

/** The folder column's folded state, remembered in this browser; it starts open. */
function useFolderColumnCollapsed(): [boolean, (next: boolean) => void] {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the stored choice is known only in the browser
      setCollapsed(window.localStorage.getItem(FOLDER_RAIL_KEY) === "1");
    } catch {
      // Storage blocked: it stays open.
    }
  }, []);
  const set = (next: boolean) => {
    setCollapsed(next);
    try {
      window.localStorage.setItem(FOLDER_RAIL_KEY, next ? "1" : "0");
    } catch {
      // Not remembered; the choice still holds for this visit.
    }
  };
  return [collapsed, set];
}

function FolderChip({ active, onClick, label, count, icon = false }: {
  active: boolean; onClick: () => void; label: string; count?: number; icon?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-primary",
        active ? "border-transparent bg-primary/10 font-semibold text-primary hover:bg-primary/15" : "border-border text-foreground hover:bg-muted",
      )}
    >
      {icon && <Folder className="h-3 w-3" aria-hidden />}
      {label}
      {count !== undefined && <span className="tabular-nums opacity-70">{count}</span>}
    </button>
  );
}

function EmptyState({
  onCreate,
  canCreate,
  t,
}: {
  onCreate: () => void;
  canCreate: boolean;
  t: ReturnType<typeof useTranslations>;
}) {
  const tGate = useTranslations("GatedButton");
  return (
    <UiEmptyState
      icon={Workflow}
      title={t("emptyTitle")}
      body={t("emptyDesc")}
      action={
        <GatedButton canAct={canCreate} gateReason={tGate("reasons.createFlows")} onClick={onCreate}>
          <Plus className="h-4 w-4" />
          {t("createFirst")}
        </GatedButton>
      }
    />
  );
}

/** A channel mark: the WhatsApp or Instagram badge on the row's tile, named for screen readers. */
function ChannelDot({ channel }: { channel: Channel }) {
  const tChannelName = useTranslations("Inbox.channel");
  return (
    <span role="img" aria-label={tChannelName(channel)} title={tChannelName(channel)} data-flow-channel={channel}
      className="ring-background absolute -right-1 -bottom-1 inline-flex rounded-full ring-2">
      <ChannelGlyph channel={channel} className="size-4" />
    </span>
  );
}

/** What starts a row, in plain words: a flow's triggers, a rule's trigger, a sequence's messages. */
function useStartsWhen(item: AutomationItem): string[] {
  const t = useTranslations("Flows.list");
  const tTriggers = useTranslations("Automations.builder.triggers");
  const tList = useTranslations("AutomationList");
  if (item.flow) return effectiveTriggers(item.flow).map((trigger) => describeTrigger(trigger, t));
  if (item.rule) {
    const type = item.rule.trigger_type;
    return [isKnownTrigger(type) ? tTriggers(`${type}.label`) : type];
  }
  return [tList("sequenceStarts", { count: item.sequence?.messages ?? 0 })];
}

function AutomationRow({
  item, folder, owner, creator, canCreate, busy, showChannel, grid, view = "list", favourite, onFavourite, onOpen, onToggleLive, onRename, onDuplicate, onSplit, onDelete, onSaveFile, onRestore, onMove, onConvert, onLogs, onCopyToFlow,
}: {
  item: AutomationItem;
  folder: string | null;
  /** The number or Instagram account the flow is tied to (2+ of a kind only). */
  owner: string | null;
  creator: CreatorLabel | null;
  canCreate: boolean;
  busy: boolean;
  /** The unified list names each row's channel. */
  showChannel: boolean;
  /** The list's column widths, the same as its headings. */
  grid: string;
  /** A row of columns, or a card in the grid. */
  view?: ListView;
  /** A06: whether the member starred the flow; null shows no star. */
  favourite: boolean | null;
  onFavourite: (on: boolean) => void;
  onOpen: () => void;
  onToggleLive: (on: boolean) => void;
  onRename: () => void;
  onDuplicate?: () => void;
  onSplit?: () => void;
  onDelete: () => void;
  /** A06 (127): save this flow to a file (admins). */
  onSaveFile?: () => void;
  onRestore?: () => void;
  onMove?: () => void;
  /** Copy a one-channel flow to the other channel (a draft). */
  onConvert?: () => void;
  onLogs?: () => void;
  /** V1 P3 row 10b: copy a rule into a draft flow (the rule stays as it is). */
  onCopyToFlow?: () => void;
}) {
  const t = useTranslations("Flows.list");
  const tRow = useTranslations("Flows.listRow");
  const tFolders = useTranslations("Flows.folders");
  const tSection = useTranslations("Flows.channelSection");
  const tList = useTranslations("AutomationList");
  const tCopy = useTranslations("Automations.copyToFlow");
  const tFile = useTranslations("Flows.file");
  const format = useFormatter();
  // Re-render every minute so "9 hours ago" stays current; passing now also keeps next-intl quiet.
  const now = useNow({ updateInterval: 60_000 });
  const sentences = itemSentences(item);
  const both = item.channel === "any";
  const singleChannel: Channel | null = item.channel === "any" ? null : item.channel;
  const KindIcon = KIND_ICON[item.kind];
  const kindLabel = tList(`kinds.${item.kind}`);
  const stateLabel = item.status === "testing" ? t("statusTesting") : tRow(`status.${STATUS_KEY[item.status]}`);
  const live = item.status === "active";
  // Turning one off stays possible: only going live can be taken away from a custom role.
  const mayPublish = { flow: useFeature("flows.publish"), rule: useFeature("automations.publish"), sequence: true }[item.kind];
  const switchable = canSwitch(item) && canCreate && (live || mayPublish);
  const runsLabel = item.kind === "sequence" ? tList("subscribers") : tRow("runs");
  const modified = format.relativeTime(new Date(item.updatedAt), now);
  const creatorName = creator
    ? t("createdBy", { name: creator.kind === "name" ? creator.name : creator.kind === "teammate" ? t("creatorTeammate") : t("creatorUnknown") })
    : null;
  const startsWhen = (
    <ul className="flex min-w-0 flex-col gap-0.5" aria-label={tList("startsWhen")}>
      {sentences.length === 0 ? <li>{tRow("noTrigger")}</li> : (
        <>
          <li className="min-w-0"><TriggerSentence sentence={sentences[0]} /></li>
          {sentences.length > 1 && (
            <li className="text-xs">{tRow("moreTriggers", { count: sentences.length - 1 })}</li>
          )}
        </>
      )}
    </ul>
  );
  const liveSwitch = (
        <span className="flex items-center justify-start" title={item.status === "archived" ? tList("archivedNoSwitch") : undefined}>
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label={tList("working")} />
          ) : (
            <Switch
              checked={live}
              disabled={!switchable}
              onCheckedChange={(on) => onToggleLive(!!on)}
              aria-label={tList("liveLabel", { name: item.name })}
            />
          )}
        </span>
  );
  const menu = (
        <div className="flex justify-end">
          <DropdownMenu>
            <DropdownMenuTrigger className="inline-flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50" aria-label={`${tRow("actions")}: ${item.name}`} disabled={busy}>
              <MoreHorizontal className="h-4 w-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              <DropdownMenuItem onClick={onOpen}>
                <Pencil className="h-3.5 w-3.5" />
                {t("edit")}
              </DropdownMenuItem>
              {onLogs && (
                <DropdownMenuItem onClick={onLogs}>
                  <FileText className="h-3.5 w-3.5" />
                  {tList("logs")}
                </DropdownMenuItem>
              )}
              {canCreate && (
                <>
                  {onDuplicate && (
                    <DropdownMenuItem onClick={onDuplicate}>
                      <Copy className="h-3.5 w-3.5" />
                      {t("duplicate")}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onClick={onRename}>
                    <PenLine className="h-3.5 w-3.5" />
                    {tList("rename.action")}
                  </DropdownMenuItem>
                  {onMove && (
                    <DropdownMenuItem onClick={onMove}>
                      <FolderInput className="h-3.5 w-3.5" />
                      {tFolders("moveTo")}
                    </DropdownMenuItem>
                  )}
                  {onCopyToFlow && (
                    <DropdownMenuItem onClick={onCopyToFlow} data-testid="rule-copy-to-flow">
                      <Workflow className="h-3.5 w-3.5" />
                      {tCopy("action")}
                    </DropdownMenuItem>
                  )}
                  {onConvert && (
                    <DropdownMenuItem onClick={onConvert}>
                      <ArrowLeftRight className="h-3.5 w-3.5" />
                      {tList(item.channel === "whatsapp" ? "convertToInstagram" : "convertToWhatsapp")}
                    </DropdownMenuItem>
                  )}
                  {onSaveFile && (
                    <DropdownMenuItem onClick={onSaveFile}>
                      <FileDown className="h-3.5 w-3.5" />
                      {tFile("save.open")}
                    </DropdownMenuItem>
                  )}
                  {onSplit && (
                    <DropdownMenuItem onClick={onSplit}>
                      <Split className="h-3.5 w-3.5" />
                      {tSection("split")}
                    </DropdownMenuItem>
                  )}
                  {onRestore && (
                    <DropdownMenuItem onClick={onRestore}>
                      <RotateCcw className="h-3.5 w-3.5" />
                      {tRow("restore")}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onClick={onDelete}>
                    <Trash2 className="h-3.5 w-3.5" />
                    {t("delete")}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
  );
  const avatar = (
    // Like an Inbox avatar: the kind in a round tile, the channel's badge at its corner.
    <span className="relative inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary" title={kindLabel}>
      <KindIcon className="h-4 w-4" aria-hidden />
      <span className="sr-only">{kindLabel}</span>
      {showChannel && singleChannel && <ChannelDot channel={singleChannel} />}
    </span>
  );
  const nameButton = (
    <button type="button" onClick={onOpen} title={creatorName ?? undefined}
      className={cn("min-w-0 rounded-sm text-left text-sm font-semibold text-foreground transition-colors duration-150 hover:text-primary focus-visible:outline-2 focus-visible:outline-primary", view === "grid" ? "line-clamp-2" : "truncate")}>
      {item.name}
    </button>
  );
  const tFavourites = useTranslations("AutomationList.manage.favourites");
  const star = favourite !== null && (
    <button type="button" aria-pressed={favourite} aria-label={tFavourites("star", { name: item.name })} title={tFavourites("label")} onClick={() => onFavourite(!favourite)}
      className={cn("relative inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-[background-color,opacity] duration-150 after:absolute after:-inset-1.5 hover:bg-muted focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-primary motion-reduce:transition-none",
        favourite ? "text-amber-500" : "text-muted-foreground not-focus-visible:not-group-hover/item:[@media(hover:hover)]:w-0 not-focus-visible:not-group-hover/item:[@media(hover:hover)]:opacity-0")}>
      <Star className={cn("size-4", favourite && "fill-current")} aria-hidden />
    </button>
  );
  const bothChip = both && (
    <span
      title={tSection("bothChannelsHelp")}
      data-flow-channel="any"
      className="inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
    >
      {tSection("bothChannels")}
    </span>
  );
  const ctrText = item.ctr === null ? tRow("noCtr") : tRow("ctrValue", { value: item.ctr });

  if (view === "grid") {
    // A card: avatar, name and menu on top, what starts it, then status, figures and the switch at the foot.
    return (
      <li
        className="group/item flex min-w-0 flex-col gap-3 rounded-2xl border border-border/70 bg-card p-4 shadow-sm transition-shadow duration-150 hover:shadow-md"
        data-flow-row={item.kind === "flow" ? item.id : undefined}
        data-automation-row={item.key}
      >
        <div className="flex min-w-0 items-start gap-3">
          {avatar}
          <div className="min-w-0 flex-1">
            {nameButton}
            <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
              {bothChip}
              {folder && (
                <span className="inline-flex min-w-0 items-center gap-1">
                  <Folder className="h-3 w-3 shrink-0" aria-hidden />
                  <span className="truncate">{folder}</span>
                </span>
              )}
              {owner && <span className="truncate" data-flow-owner>{owner}</span>}
              {(folder || owner) && <span aria-hidden>·</span>}
              <span title={format.dateTime(new Date(item.updatedAt), { dateStyle: "medium", timeStyle: "short" })}>{tRow("modified", { time: modified })}</span>
            </p>
          </div>
          <span className="-mt-1 -mr-1.5 flex shrink-0 items-center gap-1">{star}{menu}</span>
        </div>
        <div className="min-h-9 rounded-xl bg-muted/50 px-3 py-2 text-[13px] text-muted-foreground">{startsWhen}</div>
        <div className="mt-auto flex min-w-0 items-center gap-3">
          <StatusPill status={item.status} label={stateLabel} />
          <dl className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            <div className="flex items-baseline gap-1">
              <dt>{runsLabel}</dt>
              <dd className="font-semibold tabular-nums text-foreground">{format.number(item.runs)}</dd>
            </div>
            {item.kind === "sequence" && (
              <div className="flex items-baseline gap-1" data-sequence-open-rate>
                <dt className="whitespace-nowrap">{tList("seqColumns.openRate")}</dt>
                <dd className="font-semibold tabular-nums text-foreground">
                  {item.sequence?.open_rate == null ? tRow("noCtr") : tRow("ctrValue", { value: item.sequence.open_rate })}
                </dd>
              </div>
            )}
            <div className="flex items-baseline gap-1" title={tRow("ctrHelp")} data-flow-ctr={item.ctr ?? ""}>
              <dt>{tRow("ctr")}</dt>
              <dd className="font-semibold tabular-nums text-foreground">{ctrText}</dd>
            </div>
          </dl>
          {liveSwitch}
        </div>
      </li>
    );
  }

  return (
    <li
      className={cn("group/item grid grid-cols-[minmax(0,1fr)_auto_34px] items-center gap-3.5 rounded-xl px-2 py-2.5 transition-colors duration-150 hover:bg-muted/60", grid)}
      data-flow-row={item.kind === "flow" ? item.id : undefined}
      data-automation-row={item.key}
    >
      <div className="flex min-w-0 items-center gap-3">
        {avatar}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            {nameButton}
            {bothChip}
          </div>
          {(folder || owner) && (
            <p className="flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground">
              {folder && (
                <span className="inline-flex shrink-0 items-center gap-1">
                  <Folder className="h-3 w-3" aria-hidden />
                  {folder}
                </span>
              )}
              {folder && owner && <span aria-hidden>·</span>}
              {owner && <span className="truncate" data-flow-owner>{owner}</span>}
            </p>
          )}
          {/* Below lg the columns fold into the row: status, trigger, runs and when it changed. */}
          <div className="mt-1 flex min-w-0 flex-col gap-1 text-xs text-muted-foreground lg:hidden">
            {startsWhen}
            <p className="flex min-w-0 flex-wrap items-center gap-1.5">
              <StatusPill status={item.status} label={stateLabel} />
              <span>{runsLabel} {format.number(item.runs)}</span>
              <span aria-hidden>·</span>
              <span>{tRow("modified", { time: modified })}</span>
            </p>
          </div>
        </div>
        {star}
      </div>
      <div className="hidden min-w-0 text-[13px] text-muted-foreground lg:block">{startsWhen}</div>
      <span className="hidden lg:flex"><StatusPill status={item.status} label={stateLabel} /></span>
      <span className="hidden text-right text-[13px] tabular-nums text-foreground lg:block" title={runsLabel}>
        <span className="sr-only">{runsLabel}: </span>
        {format.number(item.runs)}
      </span>
      {item.kind === "sequence" && (
        <span className="hidden text-right text-[13px] tabular-nums text-foreground lg:block" data-sequence-open-rate>
          <span className="sr-only">{tList("seqColumns.openRate")}: </span>
          {item.sequence?.open_rate == null ? <span className="text-muted-foreground">{tRow("noCtr")}</span> : tRow("ctrValue", { value: item.sequence.open_rate })}
        </span>
      )}
      <span className={cn("hidden text-right text-[13px] tabular-nums text-foreground lg:block")} title={tRow("ctrHelp")} data-flow-ctr={item.ctr ?? ""}>
        <span className="sr-only">{tRow("ctr")}: </span>
        {item.ctr === null ? <span className="text-muted-foreground">{tRow("noCtr")}</span> : tRow("ctrValue", { value: item.ctr })}
      </span>
      {item.kind !== "sequence" && (
        <span className="hidden truncate text-[13px] text-muted-foreground lg:block"
          title={format.dateTime(new Date(item.updatedAt), { dateStyle: "medium", timeStyle: "short" })}>
          {modified}
        </span>
      )}
      {liveSwitch}
      {menu}
    </li>
  );
}

function DeleteDialog({ item, busy, onCancel, onConfirm }: {
  item: AutomationItem | null; busy: boolean; onCancel: () => void; onConfirm: (item: AutomationItem) => void;
}) {
  const tRow = useTranslations("Flows.listRow");
  const tList = useTranslations("AutomationList");
  return (
    <Dialog open={!!item} onOpenChange={(open) => { if (!open && !busy) onCancel(); }}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-md">
        {item && <DeleteBody item={item} busy={busy} onCancel={onCancel} onConfirm={onConfirm} tRow={tRow} tList={tList} />}
      </DialogContent>
    </Dialog>
  );
}

function DeleteBody({ item, busy, onCancel, onConfirm, tRow, tList }: {
  item: AutomationItem; busy: boolean; onCancel: () => void; onConfirm: (item: AutomationItem) => void;
  tRow: ReturnType<typeof useTranslations>; tList: ReturnType<typeof useTranslations>;
}) {
  const triggers = useStartsWhen(item);
  const archives = item.kind === "flow" && !!item.flow?.published_version_id && item.status !== "archived";
  const note = item.kind === "rule" ? tList("deleteRuleHint")
    : item.kind === "sequence" ? tList("deleteSequenceHint", { count: item.sequence?.subscribers ?? 0 })
      : archives ? tRow("deleteArchiveHint") : tRow("deletePermanent");
  return (
    <>
      <DialogHeader>
        <DialogTitle>{tRow("deleteTitle")}</DialogTitle>
        <DialogDescription className="text-muted-foreground">{item.name}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2 text-sm">
        <p className="text-foreground">{tRow("deleteTriggers")}</p>
        <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
          {triggers.map((trigger, index) => <li key={index}>{trigger}</li>)}
        </ul>
        <p className="text-xs text-muted-foreground">{note}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onCancel}>{tRow("cancel")}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => onConfirm(item)}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {tRow("confirmDelete")}
        </Button>
      </DialogFooter>
    </>
  );
}

function MoveDialog({ flow, folders, onCancel, onMove }: {
  flow: FlowRow | null; folders: FolderRow[]; onCancel: () => void; onMove: (flow: FlowRow, folderId: string | null) => void;
}) {
  return (
    <Dialog open={!!flow} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-sm">
        {flow && <MoveForm key={flow.id} flow={flow} folders={folders} onCancel={onCancel} onMove={onMove} />}
      </DialogContent>
    </Dialog>
  );
}

function MoveForm({ flow, folders, onCancel, onMove }: {
  flow: FlowRow; folders: FolderRow[]; onCancel: () => void; onMove: (flow: FlowRow, folderId: string | null) => void;
}) {
  const t = useTranslations("Flows.folders");
  const [target, setTarget] = useState<string>(flow.folder_id ?? "");
  return (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              onMove(flow, target || null);
            }}
          >
            <DialogHeader>
              <DialogTitle>{t("moveTo")}</DialogTitle>
              <DialogDescription className="text-muted-foreground">{flow.name}</DialogDescription>
            </DialogHeader>
            <div role="radiogroup" aria-label={t("filterLabel")} className="bg-muted/50 space-y-px rounded-xl p-1">
              {[{ id: "", name: t("noFolder") }, ...folders].map((folder) => {
                const on = target === folder.id;
                return (
                  <button key={folder.id || "none"} type="button" role="radio" aria-checked={on} onClick={() => setTarget(folder.id)}
                    className={cn("flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                      on ? "bg-card text-foreground font-semibold shadow-sm" : "text-foreground/85 hover:bg-card/70")}>
                    {folder.id ? <Folder className="text-muted-foreground size-4 shrink-0" aria-hidden /> : <FolderOpen className="text-muted-foreground size-4 shrink-0" aria-hidden />}
                    <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                    {on && <Check className="text-primary size-4 shrink-0" aria-hidden />}
                  </button>
                );
              })}
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onCancel}>{t("cancel")}</Button>
              <Button type="submit">{t("save")}</Button>
            </DialogFooter>
          </form>
  );
}

function FolderNameDialog({ state, onCancel, onSave }: {
  state: { mode: "create" } | { mode: "rename"; folder: FolderRow } | null; onCancel: () => void; onSave: (name: string) => void;
}) {
  return (
    <Dialog open={!!state} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-sm">
        {state && <FolderNameForm key={state.mode === "rename" ? state.folder.id : "new"} state={state} onCancel={onCancel} onSave={onSave} />}
      </DialogContent>
    </Dialog>
  );
}

function FolderNameForm({ state, onCancel, onSave }: {
  state: { mode: "create" } | { mode: "rename"; folder: FolderRow }; onCancel: () => void; onSave: (name: string) => void;
}) {
  const t = useTranslations("Flows.folders");
  const [name, setName] = useState(state.mode === "rename" ? state.folder.name : "");
  const valid = name.trim().length >= 1 && name.trim().length <= 60;
  return (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid) onSave(name.trim());
            }}
          >
            <DialogHeader>
              <DialogTitle>{state.mode === "create" ? t("new") : t("rename")}</DialogTitle>
            </DialogHeader>
            <div className="space-y-1.5">
              <label htmlFor="flow-folder-name" className="text-[13px] font-semibold text-foreground">{t("name")}</label>
              <Input id="flow-folder-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} autoFocus onFocus={(e) => e.currentTarget.select()}
                className="rounded-xl border-transparent bg-muted! shadow-none" />
              {!valid && name.length > 0 && <p className="text-xs text-destructive">{t("nameInvalid")}</p>}
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onCancel}>{t("cancel")}</Button>
              <Button type="submit" disabled={!valid}>{t("save")}</Button>
            </DialogFooter>
          </form>
  );
}

/** A trigger key's short name for the trigger filter: a flow trigger, a rule trigger, or a sequence. */
function triggerKeyLabel(key: string, tRow: ReturnType<typeof useTranslations>, tRules: ReturnType<typeof useTranslations>,
  tList: ReturnType<typeof useTranslations>): string {
  if (key === SEQUENCE_TRIGGER) return tList("kinds.sequence");
  if (tRow.has(`triggerTypes.${key}`)) return tRow(`triggerTypes.${key}`);
  return isKnownTrigger(key) ? tRules(`${key}.label`) : key;
}

/** One trigger in plain words, as the row and the delete dialog list it. */
export function describeTrigger(trigger: FlowTriggerConfig | { trigger_type: string; config: Record<string, unknown> },
  t: ReturnType<typeof useTranslations>): string {
  const cfg = trigger.config as Record<string, unknown>;
  const type = trigger.trigger_type;
  if (type === "keyword") {
    if (cfg.match_type === "regex") return t("triggerRegex");
    const keywords = Array.isArray(cfg.keywords) ? (cfg.keywords as string[]) : [];
    if (keywords.length === 0) return t("triggerKeywordNone");
    return t(cfg.match_type === "not_contains" ? "triggerKeywordNot" : "triggerKeyword", { keywords: keywords.join(", ") });
  }
  if (type === "template_reply") {
    return t("triggerTemplateReply", { template: String(cfg.template_name ?? "") });
  }
  if (type === "first_inbound_message") {
    return t("triggerFirstInbound");
  }
  if (type === "order_received") return t("triggerOrderReceived");
  if (type === "contact_created") return t("triggerContactCreated");
  if (type === "tag_added") return t("triggerTagAdded");
  if (type === "outside_hours") return t("triggerOutsideHours");
  if (isEventTriggerType(type)) return t(`triggerEvents.${type}`);
  if (type === "ad_click") {
    const ids = Array.isArray(cfg.ad_ids) ? cfg.ad_ids.length : 0;
    return ids ? t("triggerAdClick", { count: ids }) : t("triggerAdClickAny");
  }
  if (type === "default_reply") return t("triggerDefaultReply");
  if (type === "ig_comment") {
    if (cfg.any_ad === true) return t("triggerIgCommentAnyAd");
    if (cfg.post_scope === "next") return t("triggerIgCommentNext");
    if (cfg.post_scope === "caption_code") return t("triggerIgCommentCaptionCode", { code: `#${String(cfg.caption_code ?? "")}` });
    const posts = cfg.post_scope === "specific" && Array.isArray(cfg.media_ids) ? cfg.media_ids.length : 0;
    return posts ? t("triggerIgCommentSpecific", { count: posts }) : t("triggerIgCommentAny");
  }
  if (type === "ig_story_reply") return t("triggerIgStoryReply");
  if (type === "ig_story_mention") return t("triggerIgStoryMention");
  if (type === "ig_live_comment") return t("triggerIgLiveComment");
  if (type === "ig_share_to_story") return t("triggerIgShareToStory");
  if (type === "ig_shared_post") return t("triggerIgSharedPost");
  if (type === "ig_ref") {
    const refs = Array.isArray(cfg.refs) ? cfg.refs.filter((r): r is string => typeof r === "string") : [];
    return refs.length ? t("triggerIgRef", { refs: refs.join(", ") }) : t("triggerIgRefNone");
  }
  return t("triggerManual");
}
