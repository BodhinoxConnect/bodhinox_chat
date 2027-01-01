"use client";
import { authFetch } from "@/lib/auth/client";

/**
 * Single source of truth for the flow editor's state.
 *
 * Both views (list and canvas) read and mutate the same `BuilderState`
 * via `useFlowEditor()`. The provider mounts once inside
 * `FlowEditorShell`, so toggling views never resets unsaved edits.
 *
 * What lives here:
 *   - `BuilderState` shape (header fields, trigger config, nodes).
 *   - Dirty / saving / activating flags so the header save state
 *     and the leave guard share the same source.
 *   - Stage 5: undo / redo (use-history.ts) over every edit, autosave
 *     1.5 s after the last edit with a `draft_changed` conflict stop
 *     (use-autosave.ts), extra triggers, test usernames, canvas notes.
 *   - All mutations: name / description / trigger / fallback,
 *     addNode / updateNode / updateNodeConfig / updateNodePosition /
 *     removeNode, setEntryNodeId.
 *   - Side effects: save (PUT), setStatus (POST /activate),
 *     deleteFlow (DELETE then router.push).
 *   - Validation issues + the canActivate boolean.
 *
 * What does NOT live here:
 *   - List-view UI state (expanded card set, scroll refs,
 *     flash-on-jump) — those are list-only and stay in
 *     `flow-builder.tsx`.
 *   - Canvas-view UI state (selected node id, side-sheet open) —
 *     those are canvas-only and stay in `flow-canvas.tsx`.
 *
 * `removeNode` does NOT auto-clean inbound edges. The list-view's
 * NodeKeySelect dropdowns and the validator both surface dangling
 * `next_node_key` references; that visibility is enough for v1. PR 2b
 * (canvas delete via keyboard) will revisit if the canvas adds an
 * implicit-delete affordance that's easier to trip accidentally.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { toast } from "sonner";

import {
  validateFlowForActivation,
  type ValidationIssue,
} from "@/lib/flows/validate";
import { useTranslations } from "next-intl";
import { getT } from "@/lib/i18n/translate";
import { unlinkNodeReferences } from "@/lib/flows/edges";
import { withoutEndSteps } from "@/lib/flows/end-steps";
import { sendFallbackEmailUiEnabled, sendFallbackUiEnabled } from "@/lib/fallback/flag";
import { smsCampaignsUiEnabled } from "@/lib/sms/config";
import { RULES_INTO_FLOWS_TRIGGERS, startsFromComment, type CanvasNote, type FlowChannelScope, type FlowNodeRow, type FlowNodeType, type FlowRow, type FlowTriggerType } from "@/lib/flows/types";
import { focusedFieldKey, historyShortcut, isTextEditingTarget, useHistory } from "./use-history";
import { adoptMarks, goLiveOrder, keepMarks, numberChosen } from "./to-fill-ui";
import { useAutosave, type AutosaveStatus, type SaveOutcome } from "./use-autosave";
import { resolveFallbackPolicy } from "@/lib/flows/fallback";
import { flowNodesFor, isOwnScope, scopeChannels, triggerAvailableOn } from "@/lib/channels/capabilities";
import { flowListPath } from "@/lib/channels/routes";
import type { FlowChannel } from "@/types";
import { ADD_NODE_TYPES, NODE_META, STAGE5_ADD_NODE_TYPES, slugify, type BuilderNode, type NodeType } from "./shared";
import { placeableNodeTypes, withPrivateReplyEntry } from "./nodes/ig-node-config";
import { useCommentMatchV2Enabled, useDefaultReplyV2Enabled, useFollowGateV2Enabled, usePublicReplyV2Enabled } from "./triggers/ig-post-picker";
import { useFlowList } from "./forms/use-pickers";
import { useWorkspaceCapabilities } from "./palette";
import { useCan } from "@/hooks/use-can";
import { useConsentV2 } from "@/hooks/use-consent-v2";
import { useRulesIntoFlows } from "@/hooks/use-rules-into-flows";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { isPaymentEventTrigger } from "@/lib/events/payment-events-flag";
import { connectChannelIssues, issueId, nextIssueToReveal, revealOf, type IssueReveal } from "./go-live";

// ============================================================
// State shape
// ============================================================

export interface BuilderState {
  name: string;
  description: string;
  trigger_type: FlowTriggerType;
  trigger_config: Record<string, unknown>;
  entry_node_id: string | null;
  status: FlowRow["status"];
  fallback_policy: FlowRow["fallback_policy"];
  /** Numbers a draft runs for while it is being tested (digits, up to 3). */
  test_numbers: string[];
  nodes: BuilderNode[];
  /** Stage 5: further triggers (Instagram flows; triggers/trigger-stack.tsx). Absent = none. */
  extra_triggers?: Array<{ trigger_type: FlowTriggerType; config: Record<string, unknown> }>;
  /** Stage 5: Instagram usernames a draft runs for (lowercase, no @, up to 3). */
  test_usernames?: string[];
  /** Stage 5: sticky notes on the canvas (never run). */
  canvas_notes?: CanvasNote[];
}

/** Options for an edit: `key` coalesces repeated edits of one field into one undo step. */
export interface EditOptions {
  key?: string | null;
}

/** Undo and redo of every edit made in this session (use-history.ts). */
export interface EditorHistory {
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
}

export interface FlowEditorContextValue {
  /** Immutable post-load envelope: id, created_at, fallback_policy, etc. */
  flow: FlowRow;

  // Authored state
  state: BuilderState;
  /**
   * Dirty-tracking React setState. Flips `dirty` on every call. Used
   * by the list view's existing subcomponents (Header, TriggerPanel,
   * EntryPicker) which mutate multiple fields atomically — granular
   * setters below would force them to fan out the update.
   */
  setState: (
    updaterOrValue:
      | BuilderState
      | ((prev: BuilderState) => BuilderState),
    options?: EditOptions,
  ) => void;
  /** Edits the last save did not include (autosave saves them shortly). */
  dirty: boolean;
  saving: boolean;
  activating: boolean;
  /** Undo / redo (Stage 5). */
  history: EditorHistory;
  /** Autosave state for the header (Saving…, Saved, Not saved, conflict). */
  saveStatus: AutosaveStatus;
  /**
   * Saves now if anything is unsaved (after a save in flight) and resolves
   * whether the draft is saved. Publish, Pause and Archive await it.
   */
  flush: () => Promise<boolean>;
  /** Someone saved a newer draft: autosave stopped until the author reloads or overwrites. */
  conflict: boolean;
  /** Reloads the page to show the newer draft (drops this session's edits and history). */
  reloadDraft: () => void;
  /** Saves this editor's draft over the newer one and resumes autosave. */
  overwriteDraft: () => Promise<void>;
  issues: ValidationIssue[];
  canActivate: boolean;
  /** v1.3-f: message steps may carry a Failed path on this deployment. */
  sendFailurePath: boolean;
  /** Backlog 341: ONE_TIME_CODES_ENABLED, for the "Create discount code" action. */
  oneTimeCodes: boolean;
  /** Backlog 179: FLOW_TICKET_STEP_ENABLED with customer tickets on, for the "Create ticket" action. */
  ticketStep: boolean;
  /** A05: the map pin step, "skip if known" and "returning customer" are on offer. */
  extraSteps: boolean;
  /** A05: the flow's entry limit is on offer. */
  entryLimit: boolean;
  /** A06: 7 to 12 paths in a random split, and the contact's own time zone, are on offer. */
  stepOptions: boolean;
  /** A06: ref links have a QR code and may carry data. */
  refExtras: boolean;
  /** Backlog 357: the recommended product is on offer as a variable. */
  productPicks: boolean;
  /** v2.3-d: a Send template step may have a backup SMS. */
  backupSms: boolean;
  /** What the server said about a backup SMS when it refused the flow; an entry goes once its step is edited. What the form does not show is in `issues` too. */
  publishIssues: ValidationIssue[];

  // Node mutations. addNode returns the generated key so the caller
  // (a NodeCard "Add" button or canvas "+" button) can scroll to /
  // focus / open the new node.
  /** `asEntry`: also make it the flow's first step when there is none, in the same undo step. */
  addNode: (type: NodeType, options?: { asEntry?: boolean }) => string;
  updateNode: (key: string, patch: Partial<BuilderNode>) => void;
  updateNodeConfig: (key: string, patch: Record<string, unknown>) => void;
  updateNodePosition: (key: string, x: number, y: number) => void;
  /**
   * Moves nodes without dirtying the editor (layout of a flow that had no
   * positions yet). `record: true` makes it an undoable edit (Arrange).
   */
  updateNodePositions: (
    positions: Record<string, { x: number; y: number }>,
    options?: { record?: boolean },
  ) => void;
  removeNode: (key: string) => void;

  // Actions
  /** "Save now": saves the draft; resolves false when the save failed (already shown). */
  save: () => Promise<boolean>;
  setStatus: (status: BuilderState["status"]) => Promise<void>;
  /**
   * Hash of the draft as this editor last loaded or saved it. Publishing
   * sends it, so a draft another member saved since is refused (409)
   * instead of going live unseen.
   */
  draftHash: string | null;
  /** Publishes the saved draft (no save first) by draftHash; resolves true when it went live. */
  publish: () => Promise<boolean>;
  deleteFlow: () => Promise<void>;

  /**
   * Transient "look here" signal. Set when the validation panel's
   * issue is clicked — both views subscribe: list scrolls the row
   * into view and flashes its border, canvas pans the viewport to
   * the node and flashes its card. Auto-clears after 1600ms so the
   * flash is a one-shot.
   *
   * Lives in context (not local view state) so the panel can be
   * rendered ONCE in the shell and trigger flashes in whichever
   * view is currently mounted, without per-view plumbing.
   */
  flashKey: string | null;
  /** Counts requestFlash calls, so a repeat jump to the same node is still seen. */
  flashSeq: number;
  requestFlash: (key: string) => void;
  /**
   * "Set live" on a flow with errors: where the editor should go (the step,
   * the trigger or the name). Each view opens it; null until the first press.
   */
  reveal: IssueReveal | null;
  /**
   * Shows the next error (a toast that explains it, and a jump to its step or
   * trigger), cycling through the errors on each call. Resolves false when
   * there is none, so the caller can go ahead and publish. With `only`: just
   * the jump, among these errors.
   */
  revealNextIssue: (only?: (issue: ValidationIssue) => boolean) => boolean;

  /**
   * The WhatsApp number the flow triggers on (null = every number).
   * Saved on its own through PUT /api/flows/[id]/number, not by Save,
   * so it is not part of `state` and never marks the form dirty. Kept
   * here rather than in the Settings popover, which unmounts on close:
   * reopening it must show the last saved number, not the loaded row's.
   */
  triggerNumber: string | null;
  setTriggerNumber: (next: string | null) => void;
  /** The number was saved: what a flow file left open about it is answered (to-fill.ts), as on the server. */
  numberAnswered: () => void;
  /** Which channels the flow runs on (Phase 11). Saved on its own, like the trigger number. */
  channelScope: FlowChannelScope;
  setChannelScope: (next: FlowChannelScope) => void;
  /** The channel section the editor is open in (Stage 1): its back and delete links go there. */
  section: FlowChannel;
  /** The steps the add-step menus offer: those every channel of the flow runs (canvas and list). */
  nodeTypes: NodeType[];
  /** The triggers the trigger picker offers, likewise. */
  triggerTypes: BuilderState["trigger_type"][];
  /**
   * The trigger comment steps are judged by: the primary one, or a comment
   * trigger among the extra triggers (Stage 5), so a flow that also starts
   * from a comment may take a private reply.
   */
  commentTrigger: FlowTriggerType;
}

/** The trigger type comment steps follow (see FlowEditorContextValue.commentTrigger). */
export function commentTriggerOf(state: Pick<BuilderState, "trigger_type" | "extra_triggers">): FlowTriggerType {
  if (startsFromComment(state.trigger_type)) return state.trigger_type;
  return (state.extra_triggers ?? []).find((t) => startsFromComment(t.trigger_type))?.trigger_type ?? state.trigger_type;
}

/** The PUT /api/flows/[id] body for a draft (Stage 5 adds triggers, usernames, notes and the autosave base). */
/**
 * The draft marker autosave sends back as base_updated_at: draft_saved_at (moved only by draft saves),
 * else updated_at for a flow not saved since that column existed. Null when the server sent neither.
 */
export function draftMarker(flow: { draft_saved_at?: unknown; updated_at?: unknown } | null | undefined): string | null {
  if (typeof flow?.draft_saved_at === "string") return flow.draft_saved_at;
  return typeof flow?.updated_at === "string" ? flow.updated_at : null;
}

export function draftPayload(state: BuilderState, channelScope: FlowChannelScope, baseUpdatedAt: string | null): Record<string, unknown> {
  return {
    name: state.name,
    description: state.description || null,
    fallback_policy: state.fallback_policy,
    trigger_type: state.trigger_type,
    trigger_config: state.trigger_config,
    extra_triggers: state.extra_triggers ?? [],
    entry_node_id: state.entry_node_id,
    test_numbers: state.test_numbers,
    test_usernames: state.test_usernames ?? [],
    canvas_notes: state.canvas_notes ?? [],
    channel_scope: channelScope,
    nodes: state.nodes,
    // The server refuses (409 draft_changed) when its draft is newer than this; omitted, it overwrites.
    ...(baseUpdatedAt ? { base_updated_at: baseUpdatedAt } : {}),
  };
}

/** Whether a PUT answer means another save got there first (Stage 5 autosave contract). */
export function isDraftConflict(status: number, json: unknown): boolean {
  if (status !== 409 || !json || typeof json !== "object") return false;
  const body = json as Record<string, unknown>;
  return body.code === "draft_changed" || body.error === "draft_changed" || body.reason === "draft_changed";
}

/**
 * Every trigger the editor knows, in picker order. The record makes a trigger
 * type added to FlowTriggerConfig a compile error until it is placed here.
 */
const BUILDER_TRIGGER_ORDER = {
  keyword: 1, ig_comment: 2, ig_live_comment: 3, ig_story_reply: 4, ig_story_mention: 5, ig_ref: 6, template_reply: 7,
  first_inbound_message: 8, contact_created: 9, tag_added: 10, outside_hours: 11, order_received: 12, ad_click: 13, default_reply: 14,
  manual: 15, ig_share_to_story: 16, ig_shared_post: 16.5,
  order_created: 17, order_paid: 18, order_shipped: 19, order_delivered: 20, order_returned: 21, payment_received: 22, payment_failed: 22.3, refund_completed: 22.6, form_submitted: 23, deal_stage_changed: 24, cart_abandoned: 25, appointment_booked: 26, appointment_cancelled: 27, appointment_rescheduled: 28, appointment_completed: 29, appointment_no_show: 30,
  tag_removed: 31, field_changed: 32, conversation_assigned: 33, contact_date: 34, message_received: 35, button_reply: 36, schedule: 37,
} satisfies Record<FlowTriggerType, number>;
const BUILDER_TRIGGERS = (Object.keys(BUILDER_TRIGGER_ORDER) as FlowTriggerType[])
  .sort((a, b) => BUILDER_TRIGGER_ORDER[a] - BUILDER_TRIGGER_ORDER[b]);
const isRulesIntoFlows = (trigger: FlowTriggerType) => (RULES_INTO_FLOWS_TRIGGERS as readonly string[]).includes(trigger);

/**
 * The add-step menu for a scope: steps every channel it runs on offers ('any'
 * gets the overlap). The Stage 5 steps (Actions, Randomizer, Smart delay,
 * Google Sheets) join Instagram and WhatsApp flows' menus (a flow without a
 * scope is a WhatsApp flow); capabilities.ts says both channels run them. A
 * legacy flow on both channels keeps the older menu. The map pin (A05) joins
 * only with `extraSteps`, the server's switch, and Send SMS only while SMS campaigns are on. An Instagram flow gets
 * "Send a product" only with `productCards` (PRODUCT_CARDS_ENABLED, from the workspace's channel state).
 */
export function nodeTypesForScope(scope: FlowChannelScope | null | undefined, extraSteps = false, productCards = false): NodeType[] {
  const offered = scopeChannels(scope).map((channel) => new Set<string>(flowNodesFor(channel, { productCards: productCards && scope === "instagram" })));
  const single = (scope ?? "whatsapp") !== "any";
  const types = single ? [...ADD_NODE_TYPES, ...STAGE5_ADD_NODE_TYPES] : ADD_NODE_TYPES;
  return types.filter((type) => (extraSteps || type !== "send_location") && (type !== "send_sms" || smsCampaignsUiEnabled()) && offered.every((set) => set.has(type as FlowNodeType)));
}

/**
 * The trigger picker for a scope: triggers every channel it runs on offers.
 * The Rules-into-Flows triggers (P3 row 10a, forms in row 10c) join only while
 * the workspace's switch is on (useRulesIntoFlows().enabled); off or still
 * loading, the picker is exactly as before. "Payment failed" and "Refund completed" the same way, while
 * `paymentEvents` (PAYMENT_EVENT_TRIGGERS_ENABLED, from the workspace's channel state) is on. Instagram offers the order and
 * payment triggers only while `instagramOrders` (INSTAGRAM_ORDER_FLOWS_ENABLED, from the same state) is on.
 */
export function triggerTypesForScope(scope: FlowChannelScope | null | undefined, rulesIntoFlows = false, paymentEvents = false,
  instagramOrders = false): BuilderState["trigger_type"][] {
  const channels = scopeChannels(scope);
  return BUILDER_TRIGGERS.filter((trigger) => (rulesIntoFlows || !isRulesIntoFlows(trigger))
    && (paymentEvents || !isPaymentEventTrigger(trigger))
    && channels.every((channel) => triggerAvailableOn(trigger, channel, { instagramOrders })));
}

/** The section a flow opens in when the page does not say: its own channel, WhatsApp for a legacy 'any' flow. */
export function defaultSection(scope: FlowChannelScope | null | undefined): FlowChannel {
  return scope === "instagram" || isOwnScope(scope) ? scope : "whatsapp";
}

// ============================================================
// Helpers — node_key generation + per-type default configs
// ============================================================

export function uniqueNodeKey(base: string, existing: BuilderNode[]): string {
  if (!existing.some((n) => n.node_key === base)) return base;
  let i = 2;
  while (existing.some((n) => n.node_key === `${base}_${i}`)) i += 1;
  return `${base}_${i}`;
}

export function defaultConfigFor(type: NodeType): Record<string, unknown> {
  const t = getT("Flows.editorState");
  const tForm = getT("Flows.builder.form");
  switch (type) {
    case "start":
      return { next_node_key: "" };
    case "send_message":
      return { text: "", next_node_key: "" };
    case "send_buttons":
      return {
        text: "",
        buttons: [{ reply_id: "yes", title: t("defaultYes"), next_node_key: "" }],
      };
    case "send_list":
      return {
        text: "",
        button_label: t("defaultListButton"),
        sections: [
          {
            title: "",
            rows: [
              { reply_id: "row_1", title: tForm("optionN", { n: 1 }), next_node_key: "" },
            ],
          },
        ],
      };
    case "send_media":
      return {
        media_type: "image",
        media_url: "",
        caption: "",
        filename: "",
        next_node_key: "",
      };
    case "send_sms":
      return { sms_template_id: "", values: {}, next_node_key: "" };
    case "send_location":
      return { latitude: "", longitude: "", name: "", address: "", next_node_key: "" };
    case "collect_input":
      return {
        prompt_text: "",
        var_key: "answer",
        next_node_key: "",
      };
    case "ask_media":
      return { prompt_text: "", media_types: [], var_key: "media", next_node_key: "" };
    case "ask_location":
      return { prompt_text: "", var_key: "location", next_node_key: "" };
    case "ask_address":
      return { prompt_text: "", var_key: "address", next_node_key: "" };
    case "send_form":
      return { form_id: "", cta: "", body: "", var_key: "form", next_node_key: "" };
    case "payment_link":
      return { amount: "", currency: "INR", description: "", message: "", paid_next: "", expired_next: "", failed_next: "" };
    case "book_appointment":
      // No services picked = every bookable service, so a fresh step works as soon as appointments are set up.
      return { service_ids: [], staff_mode: "any", days_ahead: 7, success_next: "", unavailable_next: "", cancelled_next: "" };
    case "send_product":
      return { product_retailer_id: "", body_text: "", next_node_key: "" };
    case "send_product_list":
      return { header_text: "", body_text: "", sections: [{ title: "", product_retailer_ids: [] }], next_node_key: "" };
    case "send_catalog":
      return { body_text: "", next_node_key: "" };
    case "set_attribute":
      return { target: "var", key: "", value: "", next_node_key: "" };
    case "send_template":
      return { template_name: "", body_params: [], buttons: [], next_node_key: "" };
    case "api_request":
      return { method: "GET", url: "", params: [], headers: [], body: "", mappings: [], routes: [{ status: "2xx", next_node_key: "" }], fallback_next: "" };
    case "assign_agent":
      return { mode: "round_robin", next_node_key: "" };
    case "connect_flow":
      return { flow_id: "" };
    case "condition":
      return {
        subject: "var",
        subject_key: "",
        operator: "equals",
        value: "",
        true_next: "",
        false_next: "",
      };
    case "set_tag":
      return { mode: "add", tag_id: "", next_node_key: "" };
    case "ai_reply":
      // One answer from the knowledge base; both ports are wired by the author.
      return { instructions: "", use_knowledge: true, max_turns: 1, next_node_key: "", handoff_next: "" };
    case "conversion_event":
      return { event_name: "LeadSubmitted", next_node_key: "" };
    case "send_storefront_link":
      return { message: "", ttl_hours: 24, purpose: "shop", next_node_key: "", failed_next: "" };
    // Instagram-only steps (Stage 2).
    case "ig_comment_reply":
      return { replies: [""], next_node_key: "" };
    case "ig_private_reply":
      return { text: "", opt_in_label: t("defaultOptInLabel"), next_node_key: "" };
    case "send_card":
      return { card: { title: "", subtitle: "", buttons: [] }, next_node_key: "" };
    case "send_gallery":
      return { cards: [{ title: "", subtitle: "", buttons: [] }], next_node_key: "" };
    // Stage 5 steps (5A defaults; 5C's forms edit them).
    case "actions":
      return { actions: [], next_node_key: "" };
    case "randomizer":
      return { paths: [{ id: "A", weight: 50, next_node_key: "" }, { id: "B", weight: 50, next_node_key: "" }], sticky: false };
    case "smart_delay":
      return { mode: "duration", amount: 1, unit: "hours", next_node_key: "" };
    case "google_sheets":
      return { op: "insert_row", spreadsheet_id: "", sheet: "", columns: [], next_node_key: "", failure_next: "" };
    case "handoff":
      return { note: "" };
    case "end":
      return {};
  }
}

/**
 * Appends a new node under an already-chosen key. The key is picked
 * outside the state updater (see addNode) so the caller always gets
 * back the key the node actually receives.
 */
export function appendNode(
  s: BuilderState,
  type: NodeType,
  node_key: string,
): BuilderState {
  const next: BuilderNode = {
    node_key,
    node_type: type,
    config: defaultConfigFor(type),
  };
  // A private reply is a comment flow's first step: it becomes the entry, ahead of the old one.
  if (type === "ig_private_reply") {
    const placed = withPrivateReplyEntry([...s.nodes, next], s.entry_node_id, node_key);
    return { ...s, nodes: placed.nodes, entry_node_id: placed.entry };
  }
  return {
    ...s,
    nodes: [...s.nodes, next],
    // If this is the first node and it's a start, pick it as
    // the entry automatically. Saves a click.
    entry_node_id: s.entry_node_id ?? (type === "start" ? node_key : null),
  };
}

export function applyNodePositions(
  nodes: BuilderNode[],
  positions: Record<string, { x: number; y: number }>,
): BuilderNode[] {
  return nodes.map((n) => {
    const next = positions[n.node_key];
    return next
      ? {
          ...n,
          position_x: Math.round(next.x),
          position_y: Math.round(next.y),
        }
      : n;
  });
}

// ============================================================
// Context
// ============================================================

const FlowEditorCtx = createContext<FlowEditorContextValue | null>(null);

/** The editor when inside one (forms also render alone, in tests and previews). */
export function useOptionalFlowEditor(): FlowEditorContextValue | null {
  return useContext(FlowEditorCtx);
}

export function useFlowEditor(): FlowEditorContextValue {
  const ctx = useContext(FlowEditorCtx);
  if (!ctx) {
    throw new Error(
      "useFlowEditor must be called inside <FlowEditorProvider>",
    );
  }
  return ctx;
}

// ============================================================
// Provider
// ============================================================

interface ProviderProps {
  initialFlow: FlowRow;
  initialNodes: FlowNodeRow[];
  /** draft_hash from the page-load GET. */
  initialDraftHash?: string | null;
  /** The channel section the editor is open in; defaults to the flow's own channel. */
  section?: FlowChannel;
  /** v1.3-f: from the page-load GET; off unless the server says so. */
  sendFailurePath?: boolean;
  oneTimeCodes?: boolean;
  ticketStep?: boolean;
  /** A05, A06: likewise (extra_steps, entry_limit, step_options, ref_extras). */
  extraSteps?: boolean;
  entryLimit?: boolean;
  stepOptions?: boolean;
  refExtras?: boolean;
  /** Backlog 357: likewise (product_picks). */
  productPicks?: boolean;
  /** v2.3-d: likewise (backup_sms). */
  backupSms?: boolean;
  children: ReactNode;
}

export type PublishOutcome =
  /** `updatedAt`: the flow's draft marker (draftMarker), the base the next autosave sends (absent when the server sent none). */
  | { kind: "published"; status: BuilderState["status"]; updatedAt?: string }
  | { kind: "save_failed" }
  | { kind: "draft_changed"; message: string | null }
  /** `issues`: about a backup SMS (backupIssuesOf), absent when there are none. */
  | { kind: "failed"; message: string | null; status: number; issues?: ValidationIssue[] };

/** What a refusing answer says about a step's backup SMS. Only the server can judge that; the editor finds the rest itself. */
export function backupIssuesOf(json: { issues?: unknown }): ValidationIssue[] {
  return Array.isArray(json.issues) ? (json.issues as ValidationIssue[]).filter((i) => /^fallback_rule(\.|$)/.test(i?.field ?? "")) : [];
}

/**
 * The backup SMS in the lists of issues: what the form does not show, so every warning, and the errors too while there is no form. With the switch off
 * (`offered` false) a step that has a rule says so, in the server's own words.
 */
export function backupListIssues(nodes: readonly BuilderNode[], said: readonly ValidationIssue[], offered: boolean, form: boolean, offText: string): ValidationIssue[] {
  const off = offered ? [] : nodes.filter((n) => n.node_type === "send_template" && n.config.fallback_rule != null)
    .map((n): ValidationIssue => ({ severity: "warning", scope: "node", node_key: n.node_key, field: "fallback_rule", message: offText }));
  return [...off, ...said.filter((i) => (!form || i.severity === "warning" || (i.field?.startsWith("fallback_rule.email") && !sendFallbackEmailUiEnabled())) && !off.some((o) => o.node_key === i.node_key && o.message === i.message))];
}

/**
 * Publishes a flow's saved draft. With saveFirst, saves and stops when the
 * save fails; the hash sent is the one that save returned, else draftHash.
 * The server refuses (409) a draft other than the hashed one.
 */
export async function publishDraft(args: {
  flowId: string;
  draftHash: string | null;
  saveFirst?: () => Promise<string | null | false>;
  fetcher?: typeof authFetch;
}): Promise<PublishOutcome> {
  let hash = args.draftHash;
  if (args.saveFirst) {
    const saved = await args.saveFirst();
    if (saved === false) return { kind: "save_failed" };
    hash = saved ?? hash;
  }
  const res = await (args.fetcher ?? authFetch)(`/api/flows/${args.flowId}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(hash ? { status: "active", draft_hash: hash } : { status: "active" }),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: unknown; issues?: unknown; draft_hash?: unknown; flow?: { status?: BuilderState["status"]; updated_at?: unknown; draft_saved_at?: unknown } };
  const message = typeof json.error === "string" ? json.error : null;
  if (res.status === 409 && json.draft_hash !== undefined) return { kind: "draft_changed", message };
  if (!res.ok) {
    const issues = backupIssuesOf(json);
    return { kind: "failed", message, status: res.status, ...(issues.length ? { issues } : {}) };
  }
  const updatedAt = draftMarker(json.flow);
  return { kind: "published", status: json.flow?.status ?? "active", ...(typeof updatedAt === "string" ? { updatedAt } : {}) };
}

/** True when a click on `event` follows an in-app link the leave guard should confirm. */
export function isGuardedLinkClick(event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented" | "target">, origin: string): boolean {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!anchor || anchor.target === "_blank" || anchor.hasAttribute("download")) return false;
  try {
    const url = new URL(anchor.href, origin);
    return url.origin === origin;
  } catch {
    return false;
  }
}

export function FlowEditorProvider({
  initialFlow,
  initialNodes,
  initialDraftHash = null,
  section: sectionProp,
  sendFailurePath = false,
  oneTimeCodes = false,
  ticketStep = false,
  extraSteps = false,
  entryLimit = false,
  stepOptions = false,
  refExtras = false,
  productPicks = false,
  backupSms = false,
  children,
}: ProviderProps) {
  const router = useRouter();
  const t = useTranslations("Flows.editorState");
  const tAuto = useTranslations("Flows.autosave");
  const tHeader = useTranslations("Flows.header");
  const tGoLive = useTranslations("Flows.goLive");
  const tRules = useTranslations("Validation.flows");
  const confirm = useConfirm();

  // Authored state with undo / redo (use-history.ts). Status changes and the
  // first layout of a position-less flow are not edits (history.replace).
  const history = useHistory<BuilderState>(() => ({
    name: initialFlow.name,
    description: initialFlow.description ?? "",
    trigger_type: initialFlow.trigger_type,
    trigger_config: initialFlow.trigger_config as Record<string, unknown>,
    extra_triggers: (initialFlow.extra_triggers ?? []) as BuilderState["extra_triggers"],
    entry_node_id: initialFlow.entry_node_id,
    fallback_policy: initialFlow.fallback_policy ?? resolveFallbackPolicy(null),
    status: initialFlow.status,
    test_numbers: initialFlow.test_numbers ?? [],
    test_usernames: initialFlow.test_usernames ?? [],
    canvas_notes: initialFlow.canvas_notes ?? [],
    // End steps are optional: an old flow opens without the ones it does not need (end-steps.ts).
    // Not an edit, so the flow is not dirty until the author changes something and it is saved.
    nodes: withoutEndSteps(initialNodes.map((n) => ({
      node_key: n.node_key,
      node_type: n.node_type as NodeType,
      config: n.config as Record<string, unknown>,
      position_x: n.position_x,
      position_y: n.position_y,
    })), initialFlow.entry_node_id),
  }));
  const state = history.present;
  const { record, replace } = history;

  // Latest nodes for addNode's key choice. Kept in sync after each
  // commit, and addNode appends to it eagerly so several adds in one
  // batch still get distinct keys.
  const nodesRef = useRef(state.nodes);
  useLayoutEffect(() => {
    nodesRef.current = state.nodes;
  }, [state.nodes]);

  const [activating, setActivating] = useState(false);
  // The ref is read right after a save in the same tick; the state re-renders consumers.
  const [draftHash, setDraftHashState] = useState<string | null>(initialDraftHash);
  const draftHashRef = useRef<string | null>(initialDraftHash);
  const setDraftHash = useCallback((next: string | null) => {
    draftHashRef.current = next;
    setDraftHashState(next);
  }, []);
  const [triggerNumber, setTriggerNumber] = useState<string | null>(initialFlow.whatsapp_config_id ?? null);
  const [channelScope, setChannelScope] = useState<FlowChannelScope>(initialFlow.channel_scope ?? "whatsapp");
  const section = sectionProp ?? defaultSection(initialFlow.channel_scope);
  const commentTrigger = useMemo(() => commentTriggerOf(state), [state]);
  // The channel palette, less the comment steps this flow cannot take (ig-node-config.ts).
  const { data: channelState } = useWorkspaceChannels();
  const productCards = channelState?.productCards === true;
  const nodeTypes = useMemo(() => placeableNodeTypes(nodeTypesForScope(channelScope, extraSteps, productCards), commentTrigger, state.nodes),
    [channelScope, extraSteps, productCards, commentTrigger, state.nodes]);
  const { enabled: rulesIntoFlows, dateDaysBefore } = useRulesIntoFlows();
  const paymentEvents = channelState?.paymentEvents === true;
  const instagramOrders = channelState?.instagramOrders === true;
  const triggerTypes = useMemo(() => triggerTypesForScope(channelScope, rulesIntoFlows, paymentEvents, instagramOrders),
    [channelScope, rulesIntoFlows, paymentEvents, instagramOrders]);

  // ---- Dirty tracking: history.seq counts edits; savedSeq is the seq the last save included. ----
  const seqRef = useRef(history.seq);
  useLayoutEffect(() => {
    seqRef.current = history.seq;
  }, [history.seq]);
  const savedSeqRef = useRef(0);
  const [savedSeq, setSavedSeq] = useState(0);
  const dirty = history.seq !== savedSeq;

  // Every edit goes through history. While a text field has focus the edit
  // coalesces with the previous one from that field (one undo step per burst).
  const setState = useCallback((
    updaterOrValue: BuilderState | ((prev: BuilderState) => BuilderState),
    options?: EditOptions,
  ) => {
    const key = options?.key !== undefined ? options.key : focusedFieldKey(typeof document === "undefined" ? null : document.activeElement);
    // What a flow file could not bring over stays marked through every edit (A06, to-fill.ts).
    record((prev) => keepMarks(prev, typeof updaterOrValue === "function" ? updaterOrValue(prev) : updaterOrValue), key);
  }, [record]);
  // The server took the mark out of the draft too: saved again, so that Set live sends the hash of that draft.
  const numberAnswered = useCallback(() => replace(numberChosen, true), [replace]);

  // Cross-view "look here" signal (see FlowEditorContextValue docs).
  // Tracked via a ref alongside state so a rapid second click on a
  // different issue cancels the previous timeout instead of letting
  // the first flash linger past the new one.
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const [flashSeq, setFlashSeq] = useState(0);
  const flashTimeoutRef = useRef<number | null>(null);
  const requestFlash = useCallback((key: string) => {
    if (flashTimeoutRef.current !== null) {
      window.clearTimeout(flashTimeoutRef.current);
    }
    setFlashKey(key);
    setFlashSeq((n) => n + 1);
    flashTimeoutRef.current = window.setTimeout(() => {
      setFlashKey(null);
      flashTimeoutRef.current = null;
    }, 1600);
  }, []);
  useEffect(
    () => () => {
      if (flashTimeoutRef.current !== null) {
        window.clearTimeout(flashTimeoutRef.current);
      }
    },
    [],
  );

  // ---- Validation ----
  // The flows a Start-another-automation step can go to, with their channels (go-live.ts).
  const connectTargets = useFlowList();
  const consentV2 = useConsentV2();
  const shopifyMessages = useWorkspaceCapabilities()?.shopifyMessages;
  // As the server decides when the flow goes live (smsNeedsStopLink).
  const admin = useCan("edit-settings");
  // v3.3-a: while the switches are not known nothing is called wrong; the server checks again when the flow goes live.
  const matchV2 = useCommentMatchV2Enabled() !== false, replyV2 = usePublicReplyV2Enabled() !== false;
  const defaultReplyV2 = useDefaultReplyV2Enabled() !== false, followGateV2 = useFollowGateV2Enabled() !== false;
  const issues = useMemo<ValidationIssue[]>(
    () =>
      validateFlowForActivation(
        {
          name: state.name,
          trigger_type: state.trigger_type,
          trigger_config: state.trigger_config,
          extra_triggers: state.extra_triggers ?? [],
          entry_node_id: state.entry_node_id,
          fallback_policy: state.fallback_policy,
          channel_scope: channelScope,
          id: initialFlow.id,
        },
        state.nodes,
        { consentV2, sendFailurePath, oneTimeCodes, ticketStep, instagramOrders, productCards, dateDaysBefore, shopifyMessages, extraSteps, stepOptions, smsSteps: smsCampaignsUiEnabled(), smsNeedsStopLink: !admin, comments: { matchV2, replyV2, defaultReplyV2, followGateV2 } },
      ).concat(connectChannelIssues(state.nodes, channelScope, connectTargets, (name, target) => tGoLive(channelScope === "messenger" ? "messengerConnectsElsewhere"
        : target === "messenger" ? "connectsToMessenger" : target === "webchat" ? "connectsToWebchat" : "connectsToWhatsapp", { name }))),
    [state, channelScope, initialFlow.id, connectTargets, tGoLive, consentV2, sendFailurePath, oneTimeCodes, ticketStep, instagramOrders, productCards, dateDaysBefore, shopifyMessages, extraSteps, stepOptions, admin, matchV2, replyV2, defaultReplyV2, followGateV2],
  );
  const canActivate = useMemo(
    () => issues.every((i) => i.severity !== "error"),
    [issues],
  );

  // ---- Set live on a flow that is not ready: jump to each error in turn ----
  const [reveal, setReveal] = useState<IssueReveal | null>(null);
  const revealedRef = useRef<string | null>(null);
  const revealNextIssue = useCallback((only?: (issue: ValidationIssue) => boolean) => {
    const next = nextIssueToReveal(only ? issues.filter(only) : goLiveOrder(issues), revealedRef.current);
    if (!next) return false;
    revealedRef.current = issueId(next.issue);
    if (!only) toast.error(next.issue.message, {
      id: "flow-go-live",
      description: next.total > 1 ? tGoLive("progress", { index: next.index + 1, total: next.total }) : undefined,
    });
    if (next.issue.node_key) requestFlash(next.issue.node_key);
    setReveal((prev) => revealOf(next.issue, (prev?.seq ?? 0) + 1));
    return true;
  }, [issues, requestFlash, tGoLive]);

  // ---- Save (PUT) ----
  // The latest state for the save callbacks, which the autosave controller
  // calls outside React's render.
  const stateRef = useRef(state);
  const scopeRef = useRef(channelScope);
  useLayoutEffect(() => {
    stateRef.current = state;
    scopeRef.current = channelScope;
  }, [state, channelScope]);
  // The draft marker (draftMarker) this editor last loaded or saved: the PUT sends it
  // so a newer draft saved elsewhere is refused (409 draft_changed), not overwritten.
  const baseUpdatedAtRef = useRef<string | null>(draftMarker(initialFlow));
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);

  const [refused, setRefused] = useState<{ issues: ValidationIssue[]; nodes: BuilderNode[] } | null>(null);
  // An edit replaces the step's object, so an entry stands only while its step is the one that was refused.
  const publishIssues = useMemo(() => {
    const stepIn = (nodes: BuilderNode[], key: string | null | undefined) => nodes.find((n) => n.node_key === key);
    return refused?.issues.filter((i) => stepIn(refused.nodes, i.node_key) === stepIn(state.nodes, i.node_key)) ?? [];
  }, [refused, state.nodes]);

  // Only for the lists: whether the flow can go live is the server's word about these.
  const listed = useMemo(() => [...issues, ...backupListIssues(state.nodes, publishIssues, backupSms, backupSms && sendFallbackUiEnabled(), tRules("backupSmsOff"))],
    [issues, state.nodes, publishIssues, backupSms, tRules]);

  /** One PUT of the current draft. `overwrite` omits the base, replacing a newer draft. */
  const putDraft = useCallback(async (overwrite = false): Promise<SaveOutcome> => {
    const startSeq = seqRef.current, sent = stateRef.current, nodes = sent.nodes;
    setSaving(true);
    try {
      const res = await authFetch(`/api/flows/${initialFlow.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draftPayload(sent, scopeRef.current, overwrite ? null : baseUpdatedAtRef.current)),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: unknown; issues?: unknown; draft_hash?: unknown; flow?: { updated_at?: unknown; draft_saved_at?: unknown }; nodes?: unknown };
      if (isDraftConflict(res.status, json)) {
        setConflict(true);
        return { ok: false, conflict: true };
      }
      if (!res.ok) {
        setRefused({ issues: backupIssuesOf(json), nodes });
        return { ok: false, reason: "server", message: typeof json.error === "string" ? json.error : t("saveFailedStatus", { status: res.status }) };
      }
      if (typeof json.draft_hash === "string") setDraftHash(json.draft_hash);
      if (draftMarker(json.flow)) baseUpdatedAtRef.current = draftMarker(json.flow);
      savedSeqRef.current = startSeq;
      setSavedSeq(startSeq);
      replace((s) => adoptMarks(s, sent, json));
      setConflict(false);
      return { ok: true };
    } catch {
      return { ok: false, reason: typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "failed" };
    } finally {
      setSaving(false);
    }
  }, [initialFlow.id, setDraftHash, t, replace]);

  const isDirty = useCallback(() => seqRef.current !== savedSeqRef.current, []);
  const autosave = useAutosave({ save: () => putDraft(false), isDirty, seq: history.seq, enabled: !conflict });
  const { controller } = autosave;
  const saveStatus = autosave.status;

  const flush = useCallback(() => controller.flush(), [controller]);

  // "Save now": saves at once (or confirms nothing is unsaved) and says so.
  const save = useCallback(async () => {
    const ok = await controller.flush();
    if (ok) toast.success(t("saved"));
    else if (!controller.conflicted) toast.error(t("saveFailed"));
    return ok;
  }, [controller, t]);

  // Set when the editor itself leaves (Reload): the leave guard must not ask.
  const leavingRef = useRef(false);
  const reloadDraft = useCallback(() => {
    savedSeqRef.current = seqRef.current;
    leavingRef.current = true;
    controller.dispose();
    window.location.reload();
  }, [controller]);

  const overwriteDraft = useCallback(async () => {
    const outcome = await putDraft(true);
    if (outcome.ok) {
      controller.resume();
      toast.success(t("saved"));
    } else if (!(!outcome.ok && outcome.conflict)) {
      toast.error(t("saveFailed"));
    }
  }, [controller, putDraft, t]);

  // ---- Leave guard ----
  // Reload / tab close: the browser prompt. In-app links: a confirm while a
  // save is pending or edits are unsaved (Next's App Router fires no
  // beforeunload on client-side navigation).
  const unsaved = dirty || saving || controller.busy;
  useEffect(() => {
    if (!unsaved) return;
    const beforeUnload = (e: BeforeUnloadEvent) => {
      // The author chose Reload (dropping this session's edits): no second prompt.
      if (leavingRef.current) return;
      e.preventDefault();
      // Modern browsers ignore the return value but require something
      // truthy to actually show the native prompt.
      e.returnValue = "";
    };
    const click = (e: MouseEvent) => {
      if (!isGuardedLinkClick(e, window.location.origin)) return;
      // Hold the link, ask in the app's confirm sheet, then follow it on Leave.
      const href = ((e.target as Element).closest("a[href]") as HTMLAnchorElement).href;
      e.preventDefault();
      e.stopPropagation();
      void confirm({ title: tAuto("leaveWarning"), confirmLabel: tAuto("leave"), destructive: true }).then((leave) => {
        if (!leave) return;
        const url = new URL(href, window.location.origin);
        router.push(url.pathname + url.search + url.hash);
      });
    };
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", click, true);
    };
  }, [unsaved, tAuto, confirm, router]);

  // Applies a publish outcome. A draft another member changed is never
  // retried: the page reloads so the author sees what is saved now.
  const finishPublish = useCallback((outcome: PublishOutcome): boolean => {
    if (outcome.kind === "published") {
      // A status change moves the row's updated_at; the next autosave must not read it as someone else's save.
      if (outcome.updatedAt) baseUpdatedAtRef.current = outcome.updatedAt;
      replace((s) => ({ ...s, status: outcome.status }));
      toast.success(t("statusActivated"));
      return true;
    }
    if (outcome.kind === "draft_changed") {
      toast.error(outcome.message ?? t("draftChanged"));
      reloadDraft();
    } else if (outcome.kind === "failed") {
      const issue = outcome.issues?.find((i) => i.severity === "error");
      if (outcome.issues) setRefused({ issues: outcome.issues, nodes: stateRef.current.nodes });
      toast.error(issue?.message ?? outcome.message ?? t("statusUpdateFailedStatus", { status: outcome.status }));
      if (issue) {
        if (issue.node_key) requestFlash(issue.node_key);
        setReveal((prev) => revealOf(issue, (prev?.seq ?? 0) + 1));
      }
    } else if (!controller.conflicted) {
      toast.error(t("saveFailed"));
    }
    return false;
  }, [t, replace, reloadDraft, controller, requestFlash]);

  // Waits for any pending save, then hands publishDraft the saved draft's hash.
  const saveFirst = useCallback(async (): Promise<string | null | false> => {
    const ok = await controller.flush();
    return ok ? draftHashRef.current : false;
  }, [controller]);

  const publish = useCallback(async () => {
    setActivating(true);
    try {
      return finishPublish(await publishDraft({ flowId: initialFlow.id, draftHash: draftHashRef.current, saveFirst }));
    } catch {
      toast.error(t("statusUpdateFailed"));
      return false;
    } finally {
      setActivating(false);
    }
  }, [finishPublish, initialFlow.id, saveFirst, t]);

  // ---- Activate / Pause / Archive ----
  const setStatus = useCallback(
    async (next: BuilderState["status"]) => {
      if (next === "active" && !canActivate) {
        toast.error(t("fixIssues"));
        return;
      }
      setActivating(true);
      try {
        // Wait for the pending save so the activation validator sees the
        // latest state, and publish exactly what was saved (by its hash). A
        // failed save stops here: the older server draft must not go live.
        if (next === "active") {
          finishPublish(await publishDraft({ flowId: initialFlow.id, draftHash: draftHashRef.current, saveFirst }));
          return;
        }
        if (!(await controller.flush())) {
          if (!controller.conflicted) toast.error(t("saveFailed"));
          return;
        }
        const res = await authFetch(`/api/flows/${initialFlow.id}/activate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: next }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(json.error ?? t("statusUpdateFailedStatus", { status: res.status }));
        }
        // The server decides the resulting status: asking a published flow
        // for "draft" pauses it, so trust the response over `next`.
        const applied: BuilderState["status"] = json.flow?.status ?? next;
        if (draftMarker(json.flow)) baseUpdatedAtRef.current = draftMarker(json.flow);
        replace((s) => ({ ...s, status: applied }));
        toast.success(
          applied === "active"
            ? t("statusActivated")
            : applied === "archived"
              ? t("statusArchived")
              : applied === "paused"
                ? t("statusPaused")
                : t("statusDraft")
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : t("statusUpdateFailed");
        toast.error(msg);
      } finally {
        setActivating(false);
      }
    },
    [canActivate, saveFirst, finishPublish, initialFlow.id, t, controller, replace],
  );

  // ---- Delete ----
  const deleteFlow = useCallback(async () => {
    const yes = await confirm({ title: t("deleteConfirm", { name: state.name }), confirmLabel: tHeader("deleteForever"), destructive: true });
    if (!yes) return;
    try {
      const res = await authFetch(`/api/flows/${initialFlow.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        // 409: a published flow must be archived (with no runs left) first;
        // the server's message says so.
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error ?? t("deleteFailedStatus", { status: res.status }));
      }
      // Nothing left to save: leave without the unsaved-changes prompt.
      savedSeqRef.current = seqRef.current;
      setSavedSeq(seqRef.current);
      controller.dispose();
      router.push(flowListPath(section));
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("deleteFailed");
      toast.error(msg);
    }
  }, [initialFlow.id, router, section, state.name, t, tHeader, confirm, controller]);

  // ---- Node mutations ----
  const updateNode = useCallback(
    (key: string, patch: Partial<BuilderNode>) => {
      setState((s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.node_key === key ? { ...n, ...patch } : n,
        ),
      }));
    },
    [setState],
  );

  const updateNodeConfig = useCallback(
    (key: string, configPatch: Record<string, unknown>) => {
      setState((s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.node_key === key
            ? { ...n, config: { ...n.config, ...configPatch } }
            : n,
        ),
      }));
    },
    [setState],
  );

  const updateNodePosition = useCallback(
    (key: string, x: number, y: number) => {
      setState((s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.node_key === key
            ? { ...n, position_x: Math.round(x), position_y: Math.round(y) }
            : n,
        ),
      }), { key: null });
    },
    [setState],
  );

  const updateNodePositions = useCallback(
    (positions: Record<string, { x: number; y: number }>, options?: { record?: boolean }) => {
      // Arrange is an edit (undoable). The initial Dagre layout of a
      // position-less flow is not: opening a legacy all-zero flow must not
      // dirty the editor or start an autosave before the user edits anything.
      if (options?.record) {
        setState((s) => ({ ...s, nodes: applyNodePositions(s.nodes, positions) }), { key: null });
        return;
      }
      replace((s) => ({ ...s, nodes: applyNodePositions(s.nodes, positions) }));
    },
    [replace, setState],
  );

  const addNode = useCallback(
    (type: NodeType, options?: { asEntry?: boolean }): string => {
      const meta = NODE_META[type];
      const base = slugify(meta.slugSeed, type);
      // Choose the key here, not inside the updater: React may defer
      // the updater, and the caller needs the real key now to position /
      // wire / select it.
      const node_key = uniqueNodeKey(base, nodesRef.current);
      nodesRef.current = [
        ...nodesRef.current,
        { node_key, node_type: type, config: {} },
      ];
      setState((s) => {
        const next = appendNode(s, type, node_key);
        return options?.asEntry && !next.entry_node_id ? { ...next, entry_node_id: node_key } : next;
      }, { key: null });
      return node_key;
    },
    [setState],
  );

  const removeNode = useCallback(
    (key: string) => {
      // Auto-unlink inbound references so canvas / list deletes don't
      // leave dangling arrows behind that the validator would flag.
      // Cleared refs become "" (the "no target picked" sentinel the
      // builder forms already use).
      setState((s) => ({
        ...s,
        nodes: unlinkNodeReferences(
          s.nodes.filter((n) => n.node_key !== key),
          key,
        ),
        entry_node_id: s.entry_node_id === key ? null : s.entry_node_id,
      }), { key: null });
    },
    [setState],
  );

  const editorHistory = useMemo<EditorHistory>(
    () => ({ undo: history.undo, redo: history.redo, canUndo: history.canUndo, canRedo: history.canRedo }),
    [history.undo, history.redo, history.canUndo, history.canRedo],
  );

  // Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z and Ctrl+Y redo, in both views. While
  // focus is in a text field the browser's own undo applies to its text.
  const { undo: undoEdit, redo: redoEdit } = history;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const command = historyShortcut(e);
      if (!command || e.defaultPrevented || isTextEditingTarget(e.target)) return;
      e.preventDefault();
      if (command === "undo") undoEdit();
      else redoEdit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undoEdit, redoEdit]);

  const value = useMemo<FlowEditorContextValue>(
    () => ({
      flow: initialFlow,
      state,
      setState,
      dirty,
      saving,
      activating,
      history: editorHistory,
      saveStatus,
      flush,
      conflict,
      reloadDraft,
      overwriteDraft,
      issues: listed,
      canActivate,
      sendFailurePath,
      oneTimeCodes,
      ticketStep,
      extraSteps,
      entryLimit,
      stepOptions,
      refExtras,
      productPicks,
      backupSms,
      publishIssues,
      addNode,
      updateNode,
      updateNodeConfig,
      updateNodePosition,
      updateNodePositions,
      removeNode,
      save,
      setStatus,
      draftHash,
      publish,
      deleteFlow,
      flashKey,
      flashSeq,
      requestFlash,
      reveal,
      revealNextIssue,
      triggerNumber,
      setTriggerNumber,
      numberAnswered,
      channelScope,
      setChannelScope,
      section,
      nodeTypes,
      triggerTypes,
      commentTrigger,
    }),
    [
      initialFlow,
      state,
      setState,
      dirty,
      saving,
      activating,
      editorHistory,
      saveStatus,
      flush,
      conflict,
      reloadDraft,
      overwriteDraft,
      listed,
      canActivate,
      sendFailurePath,
      oneTimeCodes,
      ticketStep,
      extraSteps,
      entryLimit,
      stepOptions,
      refExtras,
      productPicks,
      backupSms,
      publishIssues,
      addNode,
      updateNode,
      updateNodeConfig,
      updateNodePosition,
      updateNodePositions,
      removeNode,
      save,
      setStatus,
      draftHash,
      publish,
      deleteFlow,
      flashKey,
      flashSeq,
      requestFlash,
      reveal,
      revealNextIssue,
      triggerNumber,
      numberAnswered,
      channelScope,
      section,
      nodeTypes,
      triggerTypes,
      commentTrigger,
    ],
  );

  return <FlowEditorCtx.Provider value={value}>{children}</FlowEditorCtx.Provider>;
}
