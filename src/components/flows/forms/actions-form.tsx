"use client";

/**
 * The Actions step (Stage 5): an ordered list of up to 10 actions that run
 * one after another and send nothing, then the next step. The "+ Action"
 * picker groups them as Contact data, Automation, Inbox and Ads. The same
 * list editor serves an Ask Question's "actions on a valid answer".
 *
 * The engine (5B) runs each action once per run, step and position, keeps
 * secret workspace fields out of reach and refuses a flow that starts or
 * stops itself; the form says so up front.
 */

import { useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  FLOW_ACTION_GROUPS,
  FLOW_ACTION_TYPES,
  FLOW_STEP_LIMITS,
  PAUSE_MINUTES_CHOICES,
  type FlowAction,
  type FlowActionGroup,
  type FlowActionType,
} from "@/lib/flows/types";
import { MAX_TICKET_SUBJECT, TICKET_PRIORITIES } from "@/lib/customer-tickets/types";
import { useCan } from "@/hooks/use-can";
import { MESSENGER_REFUSED_ACTIONS } from "@/lib/flows/stage5-validation";
import { useConsentV2 } from "@/hooks/use-consent-v2";
import { ONE_TIME_CODE_LIMITS } from "@/lib/flows/one-time-code-config";
import { emailToolsUiEnabled } from "@/lib/integrations/email-tools/config";
import { useFlowEditor } from "../flow-editor-state";
import type { BuilderNode } from "../shared";
import { NextNodeRow, TextRow } from "./fields";
import { useConversionEventTypes, useCustomFields, useFlowList, usePipelines, usePipelineStages, useSequences, useTeamList, useUserTags, startableFlows } from "./use-pickers";
import { useWorkspaceFields } from "./variable-picker";

type Patch = (patch: Record<string, unknown>) => void;
const label = "mb-1 block text-xs text-muted-foreground";
const help = "mt-1 text-[10px] text-muted-foreground";
const ACTION_GROUP_ORDER: FlowActionGroup[] = ["contact", "automation", "inbox", "ads"];
const INSTAGRAM_ONLY_ACTIONS = new Set<FlowActionType>(["subscribe_sequence", "unsubscribe_sequence"]);

/** A new action of `type` with its fields unset (the validator asks for the missing ones). `whatsapp`: for a WhatsApp flow. */
export function defaultAction(type: FlowActionType, whatsapp = false): FlowAction {
  switch (type) {
    case "add_tag":
    case "remove_tag":
      return { type, tag_id: "" };
    case "set_field":
      return { type, target: "contact_field", key: "", value: "" };
    case "set_workspace_field":
      return { type, key: "", mode: "set", value: "" };
    case "set_channel_consent":
      return whatsapp ? { type, channel: "whatsapp", state: "opted_in" } : { type, channel: "instagram", state: "opted_out" };
    case "subscribe_sequence":
    case "unsubscribe_sequence":
      return { type, sequence_id: "" };
    case "start_flow":
    case "stop_flow":
      return { type, flow_id: "" };
    case "pause_automations":
      return { type, minutes: 60 };
    case "resume_automations":
      return { type };
    case "log_conversion":
      return { type, event_type_id: "" };
    case "set_conversation_status":
      return { type, status: "closed" };
    case "notify_team":
      return { type, target: "assignee" };
    case "create_deal":
      return { type, pipeline_id: "", stage_id: "", title: "" };
    case "move_deal_stage":
      return { type, pipeline_id: "", stage_id: "" };
    case "add_to_email_list":
      return { type, consent_reply_id: "" };
    case "create_discount_code":
      return { type, percent: 10, hours: 48, var_key: "discount_code" };
    case "create_ticket":
      return { type, subject: "", priority: "normal" };
  }
}

/** The flow's buttons and list rows a customer can tap, as "step text > button" (the Mailchimp step's consent button choices). */
export function tappableButtons(nodes: readonly BuilderNode[]): Array<{ id: string; name: string }> {
  const seen = new Set<string>();
  const out: Array<{ id: string; name: string }> = [];
  const add = (replyId: unknown, title: unknown, step: unknown) => {
    if (typeof replyId !== "string" || !replyId || seen.has(replyId)) return;
    seen.add(replyId);
    const stepText = typeof step === "string" && step.trim() ? `${step.trim().slice(0, 40)} > ` : "";
    out.push({ id: replyId, name: `${stepText}${typeof title === "string" && title ? title : replyId}` });
  };
  for (const node of nodes) {
    const cfg = node.config as { text?: unknown; buttons?: unknown; sections?: unknown };
    if (node.node_type === "send_buttons" && Array.isArray(cfg.buttons)) {
      for (const b of cfg.buttons as Array<{ reply_id?: unknown; title?: unknown }>) add(b?.reply_id, b?.title, cfg.text);
    } else if (node.node_type === "send_list" && Array.isArray(cfg.sections)) {
      for (const section of cfg.sections as Array<{ rows?: unknown }>) {
        for (const r of Array.isArray(section?.rows) ? (section.rows as Array<{ reply_id?: unknown; title?: unknown }>) : []) add(r?.reply_id, r?.title, cfg.text);
      }
    }
  }
  return out;
}

/** Moves item `i` one place up (-1) or down (+1); out of range leaves the list as it is. */
export function moveItem<T>(list: readonly T[], i: number, dir: -1 | 1): T[] {
  const j = i + dir;
  if (i < 0 || i >= list.length || j < 0 || j >= list.length) return [...list];
  const next = [...list];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/**
 * The actions an author may add on this channel, grouped for the picker. `recordConsent`: a WhatsApp flow with the v1.1-i switch on.
 * `emailTools`: v2.4-g's "Add to Mailchimp list" (NEXT_PUBLIC_EMAIL_TOOLS_ENABLED), since left-c in Instagram flows too (the tap is proved
 * there by the button's id and title); one already in the flow is shown either way. `discountCodes`: backlog 341, for admins only. `messenger`: without the actions publishing refuses there.
 * `tickets`: backlog 179 (FLOW_TICKET_STEP_ENABLED).
 */
export function actionPickerGroups(instagram: boolean, recordConsent = false, emailTools = emailToolsUiEnabled(), discountCodes = false, messenger = false, tickets = false): Array<{ group: FlowActionGroup; types: FlowActionType[] }> {
  return ACTION_GROUP_ORDER.map((group) => ({
    group,
    types: FLOW_ACTION_TYPES.filter((type) => FLOW_ACTION_GROUPS[type] === group
      && (instagram || !INSTAGRAM_ONLY_ACTIONS.has(type)) && (type !== "set_channel_consent" || instagram || recordConsent)
      && (type !== "add_to_email_list" || emailTools) && (type !== "create_discount_code" || discountCodes) && (type !== "create_ticket" || tickets) && !(messenger && MESSENGER_REFUSED_ACTIONS.has(type))),
  })).filter((g) => g.types.length > 0);
}

export function readActions(value: unknown): FlowAction[] {
  return (Array.isArray(value) ? value : []).filter((a): a is FlowAction =>
    !!a && typeof a === "object" && (FLOW_ACTION_TYPES as readonly string[]).includes((a as { type?: string }).type ?? ""));
}

/** The ordered action list with its picker. `idBase` keeps field ids unique per step. */
export function ActionsEditor({ idBase, actions, onChange, allNodes, currentKey }: {
  idBase: string;
  actions: FlowAction[];
  onChange: (actions: FlowAction[]) => void;
  allNodes: BuilderNode[];
  currentKey: string;
}) {
  const t = useTranslations("Flows.nodes.actions");
  const { channelScope, oneTimeCodes, ticketStep } = useFlowEditor();
  // Only admins (with a custom role: of the shop) create coupons; the server refuses anyone else.
  const canCreateCoupons = useCan("edit-settings", "shop");
  const whatsapp = channelScope === "whatsapp";
  const recordConsent = useConsentV2() && whatsapp;
  const typeLabel = (action: { type: FlowActionType; channel?: string }) =>
    action.type === "set_channel_consent" && (action.channel ?? channelScope) === "whatsapp" ? t("recordConsent") : t(`types.${action.type}`);
  const [picking, setPicking] = useState(false);
  const full = actions.length >= FLOW_STEP_LIMITS.actionsMax;
  const set = (i: number, next: FlowAction) => onChange(actions.map((a, j) => (j === i ? next : a)));
  return (
    <div className="space-y-2">
      <ol className="space-y-2">
        {actions.map((action, i) => (
          <li key={i} className="rounded-xl border border-border/70 bg-muted/30 p-2.5">
            <div className="mb-2 flex items-center gap-1">
              <span className="flex-1 text-xs font-medium text-foreground">{i + 1}. {typeLabel(action)}</span>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={t("moveUp")} disabled={i === 0} onClick={() => onChange(moveItem(actions, i, -1))}>
                <ArrowUp className="size-3.5" />
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={t("moveDown")} disabled={i === actions.length - 1} onClick={() => onChange(moveItem(actions, i, 1))}>
                <ArrowDown className="size-3.5" />
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={t("remove")} onClick={() => onChange(actions.filter((_, j) => j !== i))}
                className="text-red-600 dark:text-red-400 hover:bg-red-500/10 hover:text-red-700 dark:hover:text-red-300">
                <Trash2 className="size-3.5" />
              </Button>
            </div>
            <ActionFields id={`${idBase}-${i}`} action={action} onChange={(next) => set(i, next)} allNodes={allNodes} currentKey={currentKey} />
          </li>
        ))}
      </ol>
      <Button type="button" variant="outline" size="sm" disabled={full} onClick={() => setPicking(true)}>
        <Plus className="size-3.5" />{t("add")}
      </Button>
      {full && <p className={help}>{t("limit", { max: FLOW_STEP_LIMITS.actionsMax })}</p>}
      <Dialog open={picking} onOpenChange={setPicking}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>{t("pickerTitle")}</DialogTitle></DialogHeader>
          <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
            {actionPickerGroups(channelScope === "instagram", recordConsent, undefined, oneTimeCodes && canCreateCoupons, channelScope === "messenger", ticketStep).map(({ group, types }) => (
              <section key={group}>
                <h3 className="mb-1 px-1 text-[11px] font-semibold text-muted-foreground">{t(`groups.${group}`)}</h3>
                <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {types.map((type) => (
                    <Button key={type} type="button" variant="ghost" className="h-auto min-w-0 justify-start py-2 text-start text-xs whitespace-normal"
                      onClick={() => { onChange([...actions, defaultAction(type, whatsapp)]); setPicking(false); }}>
                      {typeLabel({ type })}
                    </Button>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

type TicketAction = Extract<FlowAction, { type: "create_ticket" }>;

/** Backlog 179, "Create ticket": on its own so the teams load only where the action is used. */
export function TicketFields({ id, action, onChange }: { id: string; action: TicketAction; onChange: (action: TicketAction) => void }) {
  const t = useTranslations("Flows.nodes.actions");
  const tt = useTranslations("CustomerTickets");
  const teams = useTeamList();
  const { team_id: team, ...rest } = action;
  // A team that is gone, or not loaded yet, still shows that one is chosen.
  const options = team && !teams.some((x) => x.id === team) ? [...teams, { id: team, name: team }] : teams;
  return (
    <div className="space-y-2">
      <div>
        <label htmlFor={`${id}-subject`} className={label}>{tt("form.subject")}</label>
        <Input id={`${id}-subject`} value={action.subject} maxLength={MAX_TICKET_SUBJECT} onChange={(e) => onChange({ ...action, subject: e.target.value })} className="bg-muted" />
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-priority`} className={label}>{tt("form.priority")}</label>
          <OptionSelect id={`${id}-priority`} aria-label={tt("form.priority")} value={action.priority}
            onValueChange={(priority) => onChange({ ...action, priority: priority as TicketAction["priority"] })}
            options={TICKET_PRIORITIES.map((value) => ({ value, label: tt(`priorities.${value}`) }))} />
        </div>
        <div>
          <label htmlFor={`${id}-team`} className={label}>{tt("form.team")}</label>
          <OptionSelect id={`${id}-team`} aria-label={tt("form.team")} value={team ?? ""}
            onValueChange={(next) => onChange(next ? { ...rest, team_id: next } : rest)}
            options={[{ value: "", label: tt("form.noTeam") }, ...options.map((x) => ({ value: x.id, label: x.name }))]} />
        </div>
      </div>
      <p className={help}>{t("ticketHelp")}</p>
    </div>
  );
}

function ActionFields({ id, action, onChange, allNodes, currentKey }: {
  id: string;
  action: FlowAction;
  onChange: (action: FlowAction) => void;
  allNodes: BuilderNode[];
  currentKey: string;
}) {
  const t = useTranslations("Flows.nodes.actions");
  const tf = useTranslations("Flows.builder.form");
  const tPause = useTranslations("Inbox.pause");
  const tCode = useTranslations("Commerce.settings.marketing.cartSeries");
  const tags = useUserTags();
  const fields = useCustomFields();
  const flows = useFlowList();
  const sequences = useSequences();
  const eventTypes = useConversionEventTypes();
  const workspaceFields = useWorkspaceFields();
  const pipelines = usePipelines();
  const stages = usePipelineStages();
  const { flow, channelScope } = useFlowEditor();
  const picker = (value: string, options: Array<{ id: string; name: string }>, onPick: (v: string) => void, placeholder: string) => (
    <Select value={value} onValueChange={(v) => onPick(v ?? "")}>
      <SelectTrigger id={`${id}-pick`} aria-label={placeholder} className="bg-muted"><SelectValue placeholder={placeholder}>{(v: string) => (v ? options.find((o) => o.id === v)?.name ?? v : placeholder)}</SelectValue></SelectTrigger>
      <SelectContent>
        {options.map((o) => <SelectItem key={o.id} value={o.id}>{o.name}</SelectItem>)}
        {value && !options.some((o) => o.id === value) && <SelectItem value={value}>{value}</SelectItem>}
      </SelectContent>
    </Select>
  );
  switch (action.type) {
    case "add_tag":
    case "remove_tag":
      return picker(action.tag_id, tags.map((g) => ({ id: g.id, name: g.name })), (tag_id) => onChange({ ...action, tag_id }), tf("pickTag"));
    case "set_field":
      return (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <Select value={action.target} onValueChange={(target) => onChange({ ...action, target: target as "contact_field" | "custom_field", key: "" })}>
              <SelectTrigger aria-label={tf("setTarget")} className="bg-muted"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="contact_field">{tf("targetContactField")}</SelectItem>
                <SelectItem value="custom_field">{tf("targetCustomField")}</SelectItem>
              </SelectContent>
            </Select>
            {picker(action.key, action.target === "contact_field"
              ? ["name", "email", "phone", "company"].map((f) => ({ id: f, name: f }))
              : fields.map((f) => ({ id: f.id, name: f.field_name })), (key) => onChange({ ...action, key }),
            action.target === "contact_field" ? tf("pickField") : tf("pickCustomField"))}
          </div>
          <TextRow id={`${id}-value`} label={tf("attributeValue")} value={action.value} onChange={(value) => onChange({ ...action, value })}
            variables={{ nodes: allNodes, currentKey }} />
        </div>
      );
    case "set_workspace_field":
      return (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            {picker(action.key, workspaceFields.map((a) => ({ id: a.key, name: a.key })), (key) => onChange({ ...action, key }), tf("pickField"))}
            <Select value={action.mode} onValueChange={(mode) => onChange({ ...action, mode: mode as "set" | "increment" })}>
              <SelectTrigger aria-label={tf("actionLabel")} className="bg-muted"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="set">{t("set")}</SelectItem>
                <SelectItem value="increment">{t("increment")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {action.mode === "increment" ? (
            <div>
              <label htmlFor={`${id}-amount`} className={label}>{tf("valueLabel")}</label>
              <Input id={`${id}-amount`} type="number" inputMode="decimal" value={action.value} onChange={(e) => onChange({ ...action, value: e.target.value })} className="bg-muted" />
            </div>
          ) : (
            <TextRow id={`${id}-value`} label={tf("valueLabel")} value={action.value} onChange={(value) => onChange({ ...action, value })}
              variables={{ nodes: allNodes, currentKey }} />
          )}
        </div>
      );
    case "set_channel_consent":
      return (
        <>
          <Select value={action.state} onValueChange={(state) => onChange({ ...action, state: state as "opted_in" | "opted_out" })}>
            <SelectTrigger aria-label={t(action.channel === "whatsapp" ? "recordConsent" : "types.set_channel_consent")} className="bg-muted"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="opted_in">{t("optIn")}</SelectItem>
              <SelectItem value="opted_out">{t("optOut")}</SelectItem>
            </SelectContent>
          </Select>
          {action.channel === "whatsapp" && <p className={help}>{t("recordConsentHelp")}</p>}
        </>
      );
    case "subscribe_sequence":
    case "unsubscribe_sequence":
      return picker(action.sequence_id, sequences, (sequence_id) => onChange({ ...action, sequence_id }), t(`types.${action.type}`));
    case "start_flow":
    case "stop_flow":
      return (
        <div>
          {picker(action.flow_id, startableFlows(flows, channelScope, action.flow_id).filter((f) => f.id !== flow.id).map((f) => ({ id: f.id, name: f.name })),
            (flow_id) => onChange({ ...action, flow_id }), t(`types.${action.type}`))}
          {action.flow_id === flow.id ? <p className="mt-1 text-[10px] text-amber-700 dark:text-amber-400">{t("selfFlow")}</p> : <p className={help}>{t("selfFlow")}</p>}
        </div>
      );
    case "pause_automations":
      return (
        <Select value={action.minutes === null ? "forever" : String(action.minutes)}
          onValueChange={(v) => onChange({ ...action, minutes: v === "forever" ? null : Number(v) })}>
          <SelectTrigger aria-label={tPause("pause")} className="bg-muted"><SelectValue /></SelectTrigger>
          <SelectContent>
            {PAUSE_MINUTES_CHOICES.map((m) => (
              <SelectItem key={m ?? "forever"} value={m === null ? "forever" : String(m)}>{tPause(`choices.${m ?? "forever"}`)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    case "resume_automations":
      return null;
    case "add_to_email_list":
      return (
        <div>
          {picker(action.consent_reply_id ?? "", tappableButtons(allNodes), (consent_reply_id) => onChange({ ...action, consent_reply_id }), t("emailListButton"))}
          <p className={help}>{t("addToEmailListHelp")}</p>
        </div>
      );
    case "create_discount_code": {
      const number = (field: "percent" | "hours", text: string, min: number, max: number) => (
        <div>
          <label htmlFor={`${id}-${field}`} className={label}>{text}</label>
          <Input id={`${id}-${field}`} type="number" inputMode="numeric" min={min} max={max} value={action[field] || ""}
            onChange={(e) => onChange({ ...action, [field]: Number(e.target.value) || 0 })} className="bg-muted" />
        </div>
      );
      const L = ONE_TIME_CODE_LIMITS;
      return (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {number("percent", tCode("percent"), L.percentMin, L.percentMax)}
            {number("hours", tCode("validHours"), L.hoursMin, L.hoursMax)}
          </div>
          <div>
            <label htmlFor={`${id}-var`} className={label}>{t("discountCodeVar")}</label>
            <Input id={`${id}-var`} value={action.var_key} maxLength={100} onChange={(e) => onChange({ ...action, var_key: e.target.value.trim() })} className="bg-muted" />
          </div>
          <p className={help}>{t("discountCodeHelp", { variable: `{{vars.${action.var_key || "discount_code"}}}`, max: L.percentMax })}</p>
        </div>
      );
    }
    case "create_ticket":
      return <TicketFields id={id} action={action} onChange={onChange} />;
    case "log_conversion":
      return picker(action.event_type_id, eventTypes, (event_type_id) => onChange({ ...action, event_type_id }), t("types.log_conversion"));
    case "set_conversation_status":
      return (
        <Select value={action.status} onValueChange={(status) => onChange({ ...action, status: status as "open" | "closed" })}>
          <SelectTrigger aria-label={t("types.set_conversation_status")} className="bg-muted"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="open">{t("opened")}</SelectItem>
            <SelectItem value="closed">{t("closed")}</SelectItem>
          </SelectContent>
        </Select>
      );
    case "create_deal":
    case "move_deal_stage": {
      const stageOptions = stages.filter((s) => s.pipeline_id === action.pipeline_id).map((s) => ({ id: s.id, name: s.name }));
      return (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            {picker(action.pipeline_id, pipelines, (pipeline_id) => onChange({ ...action, pipeline_id, stage_id: "" }), t("pipeline"))}
            {picker(action.stage_id, stageOptions, (stage_id) => onChange({ ...action, stage_id }), t("stage"))}
          </div>
          {action.type === "create_deal" ? (
            <>
              <TextRow id={`${id}-title`} label={t("dealTitle")} value={action.title} onChange={(title) => onChange({ ...action, title })}
                variables={{ nodes: allNodes, currentKey }} />
              <div>
                <label htmlFor={`${id}-deal-value`} className={label}>{t("dealValue")}</label>
                <Input id={`${id}-deal-value`} type="number" min={0} inputMode="decimal" value={action.value ?? 0}
                  onChange={(e) => onChange({ ...action, value: Math.max(0, Number(e.target.value) || 0) })} className="bg-muted" />
              </div>
              <p className={help}>{t("createDealHelp")}</p>
            </>
          ) : (
            <>
              <Select value={action.status ?? "open"} onValueChange={(v) => onChange({ ...action, status: v === "won" || v === "lost" ? v : undefined })}>
                <SelectTrigger aria-label={t("dealStatus")} className="bg-muted"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="open">{t("dealKeepOpen")}</SelectItem>
                  <SelectItem value="won">{t("dealWon")}</SelectItem>
                  <SelectItem value="lost">{t("dealLost")}</SelectItem>
                </SelectContent>
              </Select>
              <p className={help}>{t("moveDealHelp")}</p>
            </>
          )}
        </div>
      );
    }
    case "notify_team":
      return (
        <div className="space-y-2">
          <Select value={action.target} onValueChange={(target) => onChange({ ...action, target: target as "assignee" | "admins" })}>
            <SelectTrigger aria-label={t("types.notify_team")} className="bg-muted"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="assignee">{t("assignee")}</SelectItem>
              <SelectItem value="admins">{t("admins")}</SelectItem>
            </SelectContent>
          </Select>
          <div>
            <label htmlFor={`${id}-note`} className={label}>{t("note")}</label>
            <Input id={`${id}-note`} value={action.note ?? ""} maxLength={FLOW_STEP_LIMITS.notifyNoteChars}
              onChange={(e) => onChange({ ...action, note: e.target.value || undefined })} className="bg-muted" />
          </div>
        </div>
      );
  }
}

export function ActionsForm({ node, allNodes, onUpdateConfig }: { node: BuilderNode; allNodes: BuilderNode[]; onUpdateConfig: Patch }) {
  const t = useTranslations("Flows.nodes.actions");
  const tf = useTranslations("Flows.builder.form");
  const actions = readActions(node.config.actions);
  return (
    <>
      <p className="text-xs font-medium text-foreground">{t("title")}</p>
      <ActionsEditor idBase={`actions-${node.node_key}`} actions={actions} onChange={(next) => onUpdateConfig({ actions: next })}
        allNodes={allNodes} currentKey={node.node_key} />
      <NextNodeRow value={typeof node.config.next_node_key === "string" ? node.config.next_node_key : ""} allNodes={allNodes}
        currentKey={node.node_key} onChange={(v) => onUpdateConfig({ next_node_key: v })} label={tf("thenAdvanceTo")} />
    </>
  );
}
