"use client";

/**
 * Stage 5 trigger stack: a flow starts on its primary trigger or any of its
 * `extra_triggers`. Only Instagram flows may add triggers, only of the
 * combinable types (COMBINABLE_TRIGGERS), and at most
 * FLOW_TRIGGER_LIMITS.extraTriggers beside the primary one. The pure rules
 * below are what the "When…" card, the list view and the picker share; the
 * publish validator (5B) checks the same rules on the server.
 */

import { useMemo, useState } from "react";
import { Plus, Search, Trash2, Zap } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SelectGroup, SelectItem, SelectLabel } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { isPaymentEventTrigger } from "@/lib/events/payment-events-flag";
import { isEventTriggerType } from "@/lib/events/types";
import {
  FLOW_TRIGGER_LIMITS,
  isCombinableTrigger,
  startsFromComment,
  type FlowChannelScope,
  type FlowTriggerType,
} from "@/lib/flows/types";
import type { BuilderState } from "../flow-editor-state";
import { defaultTriggerConfig, placePrivateReply, readStrings } from "./ig-trigger-config";
import { triggerTitleKey } from "./trigger-form";

type Config = Record<string, unknown>;

/** One trigger as the stack shows it; index 0 is the primary trigger. */
export interface StackTrigger {
  trigger_type: FlowTriggerType;
  config: Config;
}

/** Why "New trigger" is unavailable, or null when a trigger can be added. */
export type AddTriggerBlock = "onlyInstagram" | "notCombinable" | "limitReached";

export const MAX_TRIGGERS = 1 + FLOW_TRIGGER_LIMITS.extraTriggers;

/** The well-formed extra triggers stored on the state. */
export function readExtraTriggers(value: unknown): StackTrigger[] {
  return (Array.isArray(value) ? value : []).filter((entry): entry is StackTrigger => {
    const e = entry as Record<string, unknown> | null;
    return !!e && typeof e === "object" && typeof e.trigger_type === "string" && !!e.config && typeof e.config === "object" && !Array.isArray(e.config);
  });
}

/** The primary trigger first, then the extras. */
export function stackTriggers(state: Pick<BuilderState, "trigger_type" | "trigger_config" | "extra_triggers">): StackTrigger[] {
  return [{ trigger_type: state.trigger_type, config: state.trigger_config }, ...readExtraTriggers(state.extra_triggers)];
}

export function addTriggerBlock(scope: FlowChannelScope | null | undefined, primary: FlowTriggerType, extraCount: number): AddTriggerBlock | null {
  if (scope !== "instagram") return "onlyInstagram";
  if (!isCombinableTrigger(primary)) return "notCombinable";
  if (extraCount >= FLOW_TRIGGER_LIMITS.extraTriggers) return "limitReached";
  return null;
}

/** The picker's entries: every offered trigger, the combinable ones selectable. */
export function triggerPickerOptions(offered: readonly FlowTriggerType[]): Array<{ type: FlowTriggerType; combinable: boolean }> {
  return offered.map((type) => ({ type, combinable: isCombinableTrigger(type) }));
}

/** The trigger picker's sections: the channel's messages and comments, then contacts, orders, forms and appointments. */
export type TriggerGroup = "instagram" | "whatsapp" | "webchat" | "messenger" | "contact" | "orders" | "leads" | "appointments";

/**
 * Which section a trigger is listed under. Instagram-only and WhatsApp-only
 * triggers go under their channel; message triggers both channels offer go
 * under the flow's own channel; new contact, tag added and starting by hand
 * under "Contacts"; then orders and payments, forms and leads, and
 * appointments each in a short section of their own, so no section is a wall.
 */
export function triggerGroupOf(type: FlowTriggerType, scope: FlowChannelScope | null | undefined): TriggerGroup {
  if (scope === "webchat") return "webchat";
  if (type.startsWith("ig_")) return "instagram";
  if (type.startsWith("appointment_")) return "appointments";
  if (type === "form_submitted" || type === "deal_stage_changed") return "leads";
  if (type.startsWith("order_") && type !== "order_received" || type === "payment_received" || isPaymentEventTrigger(type) || type === "cart_abandoned") return "orders";
  if (type === "manual" || type === "contact_created" || type === "tag_added" || isEventTriggerType(type)) return "contact";
  // P3 row 10c: the Rules-into-Flows contact events and the schedule sit with the contact triggers.
  if (type === "tag_removed" || type === "field_changed" || type === "conversation_assigned" || type === "contact_date" || type === "schedule") return "contact";
  if (type === "template_reply" || type === "order_received") return "whatsapp";
  return scope === "instagram" || scope === "messenger" ? scope : "whatsapp";
}

/** The picker's entries in sections (the flow's channel first, then contacts, orders, forms and leads, appointments); empty sections are left out. */
export function triggerPickerGroups(offered: readonly FlowTriggerType[], scope: FlowChannelScope | null | undefined): Array<{ group: TriggerGroup; options: Array<{ type: FlowTriggerType; combinable: boolean }> }> {
  const events: TriggerGroup[] = ["contact", "orders", "leads", "appointments"];
  const order: TriggerGroup[] = ["webchat", "messenger", ...(scope === "instagram" ? ["instagram", "whatsapp"] as const : ["whatsapp", "instagram"] as const), ...events];
  const options = triggerPickerOptions(offered);
  return order
    .map((group) => ({ group, options: options.filter((o) => triggerGroupOf(o.type, scope) === group) }))
    .filter((g) => g.options.length > 0);
}

/** Adds a combinable trigger with its starting settings; a comment trigger also makes a private reply the first step. */
export function addExtraTrigger(state: BuilderState, type: FlowTriggerType): BuilderState {
  if (!isCombinableTrigger(type)) return state;
  const extras = readExtraTriggers(state.extra_triggers);
  if (extras.length >= FLOW_TRIGGER_LIMITS.extraTriggers) return state;
  const next: BuilderState = { ...state, extra_triggers: [...extras, { trigger_type: type, config: defaultTriggerConfig(type) }] };
  return startsFromComment(type) ? placePrivateReply(next) : next;
}

/**
 * Removes trigger `index` (0 = primary). Removing the primary promotes the
 * first extra; the only trigger cannot be removed.
 */
export function removeTrigger(state: BuilderState, index: number): BuilderState {
  const extras = readExtraTriggers(state.extra_triggers);
  if (index === 0) {
    if (!extras.length) return state;
    const [first, ...rest] = extras;
    return { ...state, trigger_type: first.trigger_type, trigger_config: first.config, extra_triggers: rest };
  }
  if (index - 1 >= extras.length) return state;
  return { ...state, extra_triggers: extras.filter((_, i) => i !== index - 1) };
}

/** Replaces the settings of trigger `index`. */
export function setTriggerConfig(state: BuilderState, index: number, config: Config): BuilderState {
  if (index === 0) return { ...state, trigger_config: config };
  const extras = readExtraTriggers(state.extra_triggers);
  if (index - 1 >= extras.length) return state;
  return { ...state, extra_triggers: extras.map((e, i) => (i === index - 1 ? { ...e, config } : e)) };
}

/** A short line under a trigger's title: its keywords, intent, refs or chosen ads. */
export function triggerDetail(trigger: StackTrigger): string | null {
  const c = trigger.config;
  const list = (values: string[], max = 4) => (values.length ? values.slice(0, max).join(", ") + (values.length > max ? ` +${values.length - max}` : "") : null);
  switch (trigger.trigger_type) {
    case "keyword":
      if (c.match_type === "intent") return typeof c.intent === "string" && c.intent ? `“${c.intent.slice(0, 60)}”` : null;
      if (c.match_type === "regex") return typeof c.pattern === "string" && c.pattern ? `/${c.pattern}/` : null;
      return list(readStrings(c.keywords));
    case "ig_comment": {
      // v3.3-a: with a second list the comment needs a word of each. One word of each fits the card.
      const first = readStrings(c.include_keywords), second = readStrings(c.include_keywords_2);
      return first.length && second.length ? `${list(first, 1)} & ${list(second, 1)}` : list(first.length ? first : second);
    }
    case "ig_story_reply":
    case "ig_live_comment":
      return list(readStrings(c.keywords));
    case "ig_ref":
      return list(readStrings(c.refs));
    case "ad_click":
      return list(readStrings(c.ad_ids));
    case "button_reply":
      return list(readStrings(c.reply_ids));
    case "schedule":
      return typeof c.schedule === "string" && c.schedule.trim() ? c.schedule.trim() : null;
    default:
      return null;
  }
}

// ------------------------------------------------------------ UI

/** Rows of the stack with a "New trigger" button (or the reason it is unavailable). */
export function TriggerStackRows({ triggers, selected, scope, onSelect, onRemove, onAdd, compact = false }: {
  triggers: StackTrigger[];
  selected?: number | null;
  scope: FlowChannelScope;
  onSelect: (index: number) => void;
  onRemove?: (index: number) => void;
  onAdd: () => void;
  compact?: boolean;
}) {
  const t = useTranslations("Flows.builder");
  const tm = useTranslations("Flows.multiTrigger");
  const block = addTriggerBlock(scope, triggers[0].trigger_type, triggers.length - 1);
  return (
    <div className="flex flex-col gap-1.5">
      {triggers.map((trigger, i) => {
        const detail = triggerDetail(trigger);
        return (
          <div key={i} className={cn("group flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-2",
            selected === i && "border-primary ring-1 ring-primary/40")}>
            <button type="button" onClick={() => onSelect(i)} className="nodrag flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-2 focus-visible:outline-primary">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary"><Zap className="size-3.5" /></span>
              <span className="min-w-0">
                <span className="block truncate text-xs font-medium text-foreground">{t(triggerTitleKey(trigger.trigger_type, scope))}</span>
                {detail && !compact && <span className="block truncate text-[10.5px] text-muted-foreground">{detail}</span>}
              </span>
            </button>
            {onRemove && triggers.length > 1 && (
              <button type="button" aria-label={tm("removeTrigger")} title={tm("removeTrigger")} onClick={() => onRemove(i)}
                className="nodrag rounded p-1 text-muted-foreground hover:bg-red-500/10 hover:text-red-400 focus-visible:outline-2 focus-visible:outline-primary">
                <Trash2 className="size-3.5" />
              </button>
            )}
          </div>
        );
      })}
      {block !== "onlyInstagram" && (
        <div>
          <button type="button" onClick={onAdd} disabled={block !== null}
            title={block ? tm(block === "limitReached" ? "limitReached" : "notCombinable", { max: MAX_TRIGGERS }) : undefined}
            className="nodrag inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-2.5 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:text-muted-foreground disabled:hover:bg-transparent">
            <Plus className="size-3.5" />{tm("addTrigger")}
          </button>
          {block && <p className="mt-1 text-[10px] text-muted-foreground">{tm(block === "limitReached" ? "limitReached" : "notCombinable", { max: MAX_TRIGGERS })}</p>}
        </div>
      )}
    </div>
  );
}

/** Sections a trigger select keeps behind "More triggers": business events most flows never use. */
const MORE_TRIGGER_GROUPS: readonly TriggerGroup[] = ["orders", "leads", "appointments"];

/**
 * A trigger-type select's options, in the picker's sections. The channel's
 * own triggers and Contacts show first; orders, forms and leads, and
 * appointments wait behind "More triggers" (shown at once when the picked
 * trigger is one of them).
 */
export function TriggerTypeOptions({ offered, scope, value }: { offered: readonly FlowTriggerType[]; scope: FlowChannelScope; value?: FlowTriggerType }) {
  const t = useTranslations("Flows.builder");
  const tm = useTranslations("Flows.multiTrigger");
  const groups = triggerPickerGroups(offered, scope);
  const isMore = (group: TriggerGroup) => MORE_TRIGGER_GROUPS.includes(group);
  const [all, setAll] = useState(() => !!value && groups.some((g) => isMore(g.group) && g.options.some((o) => o.type === value)));
  const shown = all ? groups : groups.filter((g) => !isMore(g.group));
  const hiddenCount = groups.filter((g) => isMore(g.group)).reduce((n, g) => n + g.options.length, 0);
  return (
    <>
      {shown.map(({ group, options }) => (
        <SelectGroup key={group}>
          <SelectLabel className="text-[11px] font-semibold">{tm(`groups.${group}`)}</SelectLabel>
          {options.map(({ type }) => <SelectItem key={type} value={type}>{t(triggerTitleKey(type, scope))}</SelectItem>)}
        </SelectGroup>
      ))}
      {!all && hiddenCount > 0 && (
        <button type="button" onClick={() => setAll(true)} data-testid="more-triggers"
          className="mt-0.5 flex min-h-[34px] w-full items-center gap-1.5 rounded-[9px] px-2.5 text-left text-[13px] font-medium text-primary hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-primary">
          <Plus className="size-3.5" aria-hidden />
          {tm("moreTriggers", { count: hiddenCount })}
        </button>
      )}
    </>
  );
}

/**
 * "Start this automation when…": search, then the triggers in sections
 * (Instagram, WhatsApp, Contact events). Combinable triggers are selectable;
 * the rest are shown greyed with "Works alone".
 */
export function TriggerPickerDialog({ open, onOpenChange, offered, scope, onPick }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  offered: readonly FlowTriggerType[];
  /** The flow's channels: decides which section the shared message triggers sit in. */
  scope: FlowChannelScope;
  onPick: (type: FlowTriggerType) => void;
}) {
  const t = useTranslations("Flows.builder");
  const tm = useTranslations("Flows.multiTrigger");
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    const matching = offered.filter((type) => !q || t(triggerTitleKey(type, scope)).toLocaleLowerCase().includes(q));
    return triggerPickerGroups(matching, scope);
  }, [offered, query, scope, t]);
  return (
    <Dialog open={open} onOpenChange={(next) => { onOpenChange(next); if (!next) setQuery(""); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{tm("pickerTitle")}</DialogTitle>
          <DialogDescription className="sr-only">{tm("notCombinable")}</DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" />
          <Input autoFocus aria-label={tm("search")} placeholder={tm("search")} value={query} onChange={(e) => setQuery(e.target.value)} className="h-9 pl-8 text-xs" />
        </div>
        <div className="flex max-h-80 flex-col gap-3 overflow-y-auto" data-testid="trigger-picker">
          {groups.map(({ group, options }) => (
            <section key={group} data-trigger-group={group} aria-label={tm(`groups.${group}`)}>
              <h3 className="px-2 pb-1 text-[11px] font-semibold text-muted-foreground">{tm(`groups.${group}`)}</h3>
              <div className="flex flex-col gap-0.5">
                {options.map(({ type, combinable }) => (
                  <Button key={type} type="button" variant="ghost" disabled={!combinable} title={combinable ? undefined : tm("notCombinable")}
                    className="h-auto justify-start gap-2 py-2 text-left" onClick={() => { onPick(type); onOpenChange(false); setQuery(""); }}>
                    <Zap className="size-3.5 text-primary" />
                    <span className="flex-1 text-sm">{t(triggerTitleKey(type, scope))}</span>
                    {!combinable && <span className="text-[10.5px] font-normal text-muted-foreground">{tm("worksAlone")}</span>}
                  </Button>
                ))}
              </div>
            </section>
          ))}
          {!groups.length && <p className="px-2 py-4 text-center text-xs text-muted-foreground">{t("studioNoResults")}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
