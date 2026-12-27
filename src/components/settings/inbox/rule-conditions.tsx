"use client";

/**
 * The conditions of a rule (tag, words, number, channel, working hours, contact fields): the editor and the plain line that
 * describes them, shared by the routing rules and the inbox rules (A04). Website chat is offered to routing rules only.
 */

import { useEffect, useState } from "react";
import { Plus, X } from "lucide-react";
import { useTranslations } from "next-intl";

import { useDirection } from "@/components/app-direction";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { authFetch } from "@/lib/auth/client";
import type { WorkspaceChannels } from "@/lib/channels/workspace";
import {
  CONTACT_FIELD_KEYS, FIELD_OPS, MAX_FIELD_CONDITIONS, MAX_FIELD_VALUE, MAX_KEYWORDS,
  type ContactFieldCondition, type ContactFieldKey, type FieldOp, type RoutingConditions,
} from "@/lib/inbox/routing-contract";
import { NumberSelect } from "../numbers/number-select";
import { numberLabel, useWhatsAppNumbers } from "../numbers/use-whatsapp-numbers";

export interface Tag { id: string; name: string }
export interface CustomField { id: string; field_name: string }

/** The arrow between a rule's conditions and what it does, in the reading direction (Arabic reads to the left). */
export const useRuleArrow = () => (useDirection() === "rtl" ? "←" : "→");

type HoursChoice = "any" | "within" | "outside";
type ChannelChoice = NonNullable<RoutingConditions["channel"]>;

/** Website chat (v1.2-w2) is offered while the workspace state carries it (WEBCHAT_ENABLED), or kept on a rule that has it. */
export function showWebchatChannel(state: { webchat?: unknown } | null | undefined, ruleChannel: string | undefined): boolean {
  return Boolean(state?.webchat) || ruleChannel === "webchat";
}

/** Messenger (v2.3-f) is offered while a Page is or was connected, or kept on a rule that has it. */
export function showMessengerChannel(state: Pick<WorkspaceChannels, "messenger"> | null | undefined, ruleChannel: string | undefined): boolean {
  return state?.messenger?.inUse === true || ruleChannel === "messenger";
}

/** The widget choices of a web chat rule (v1.2-w7): any, the workspace's widgets, and a stored one that is gone. */
export function widgetOptions(widgets: readonly { id: string; name: string }[], stored: string | null,
  labels: { any: string; deleted: string }): { value: string; label: string }[] {
  return [
    { value: "", label: labels.any },
    ...widgets.map((widget) => ({ value: widget.id, label: widget.name })),
    ...(stored && !widgets.some((widget) => widget.id === stored) ? [{ value: stored, label: labels.deleted }] : []),
  ];
}

/** v3.0-d: one contact condition as the sheet edits it; field is a contact field's key or a custom field's id. */
export interface FieldRow { field: string; op: FieldOp; value: string }

const isContactField = (field: string): field is ContactFieldKey => (CONTACT_FIELD_KEYS as readonly string[]).includes(field);
const needsValue = (op: FieldOp) => op !== "is_set" && op !== "is_not_set";

export const toFieldRows = (conditions: readonly ContactFieldCondition[] | undefined): FieldRow[] =>
  (conditions ?? []).map((c) => ({ field: "field" in c ? c.field : c.custom_field_id, op: c.op, value: c.value ?? "" }));

export const toFieldConditions = (rows: readonly FieldRow[]): ContactFieldCondition[] => rows.map((row) => ({
  ...(isContactField(row.field) ? { field: row.field } : { custom_field_id: row.field }),
  op: row.op,
  ...(needsValue(row.op) ? { value: row.value.trim() } : {}),
}));

/** A row without the value it needs would be refused; dropping it would make the rule match more than was asked. */
export const fieldRowsComplete = (rows: readonly FieldRow[]): boolean =>
  rows.every((row) => !needsValue(row.op) || (row.field === "phone" ? /\d/.test(row.value) : row.value.trim() !== ""));

/** v3.0-d: up to five conditions on the contact's fields; read-only while the switch is off and the rule has some. */
function ContactFieldRows({ rows, customFields, readOnly, onChange }: {
  rows: FieldRow[]; customFields: CustomField[]; readOnly: boolean; onChange: (rows: FieldRow[]) => void;
}) {
  const t = useTranslations("Settings.routingRules");
  const patch = (index: number, next: Partial<FieldRow>) => onChange(rows.map((row, i) => (i === index ? { ...row, ...next } : row)));
  const fieldOptions = (stored: string) => [
    ...CONTACT_FIELD_KEYS.map((key) => ({ value: key as string, label: t(`field_${key}`) })),
    ...customFields.map((field) => ({ value: field.id, label: field.field_name })),
    ...(isContactField(stored) || customFields.some((field) => field.id === stored) ? [] : [{ value: stored, label: t("deletedField") }]),
  ];
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-foreground">{t("fields")}</p>
      {readOnly && <p className="text-xs text-muted-foreground">{t("fieldsOff")}</p>}
      {rows.map((row, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <OptionSelect className="min-w-32 flex-1" aria-label={t("fieldLabel")} value={row.field} disabled={readOnly}
            onValueChange={(field) => patch(i, { field })} options={fieldOptions(row.field)} />
          <OptionSelect className="min-w-32 flex-1" aria-label={t("opLabel")} value={row.op} disabled={readOnly}
            onValueChange={(op) => patch(i, { op: op as FieldOp })} options={FIELD_OPS.map((op) => ({ value: op, label: t(`op_${op}`) }))} />
          {needsValue(row.op) && (
            <Input className="min-w-32 flex-1 bg-muted" aria-label={t("fieldValue")} placeholder={t("fieldValue")} value={row.value}
              maxLength={MAX_FIELD_VALUE} disabled={readOnly} onChange={(e) => patch(i, { value: e.target.value })} />
          )}
          {!readOnly && (
            <Button type="button" variant="ghost" size="icon" className="size-11 sm:size-9" aria-label={t("removeField")}
              onClick={() => onChange(rows.filter((_, other) => other !== i))}>
              <X className="size-4" />
            </Button>
          )}
        </div>
      ))}
      {!readOnly && rows.length < MAX_FIELD_CONDITIONS && (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...rows, { field: "city", op: "equals", value: "" }])}>
          <Plus className="size-3.5" /> {t("addField")}
        </Button>
      )}
    </div>
  );
}

export type ConditionKind = "keywords" | "tags" | "channel" | "number" | "hours";

/** An added words or tags condition with nothing in it would be left out, and the rule would match every new chat. */
export const conditionsComplete = (shown: readonly ConditionKind[], words: readonly string[], tagIds: readonly string[]): boolean =>
  (!shown.includes("keywords") || words.length > 0) && (!shown.includes("tags") || tagIds.length > 0);

/** One plain line for a rule's conditions: "New chats · mention refund · on WhatsApp"; `start` replaces "New chats". */
export function describeConditions(
  c: RoutingConditions,
  tags: Tag[],
  numbers: ReturnType<typeof useWhatsAppNumbers>["numbers"],
  t: ReturnType<typeof useTranslations<"Settings.routingRules">>,
  start?: string,
): string {
  const parts: string[] = [];
  if (c.keywords_any?.length) parts.push(t("sumMention", { words: c.keywords_any.join(", ") }));
  if (c.tags_any?.length) parts.push(t("sumTagged", { tags: c.tags_any.map((id) => tags.find((x) => x.id === id)?.name ?? "?").join(", ") }));
  if (c.channel) parts.push(t("sumOn", { channel: c.channel === "whatsapp" ? t("channelWhatsapp") : c.channel === "webchat" ? t("channelWebchat") : c.channel === "messenger" ? t("channelMessenger") : t("channelInstagram") }));
  if (c.whatsapp_config_id) {
    const n = numbers.find((x) => x.id === c.whatsapp_config_id);
    parts.push(t("sumNumber", { number: n ? numberLabel(n, tn(t)) : "?" }));
  }
  if (c.within_working_hours !== undefined) parts.push(c.within_working_hours ? t("sumWithin") : t("sumOutside"));
  if (c.contact_fields?.length) parts.push(t("fieldsSummary", { count: c.contact_fields.length }));
  return [parts.length ? start ?? t("sumNewChats") : t("whoAll"), ...parts].join(" · ");
}

// numberLabel wants a translator for "unnamedNumber"; reuse the rule namespace's own copy of that phrase.
const tn = (t: ReturnType<typeof useTranslations<"Settings.routingRules">>) =>
  (_key: "unnamedNumber", values: { phoneNumberId: string }) => t("unnamedNumber", values);

export const toggleIn = (list: string[], id: string, on: boolean) => (on ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id));

/** The state of the condition editor. `webchat` false: website chat is not offered. `messenger` true (routing rules): Messenger may be. */
export function useRuleConditions(initial: RoutingConditions | undefined, numberCount: number, webchat = true, messenger = false) {
  const [tagIds, setTagIds] = useState<string[]>(initial?.tags_any ?? []);
  const [keywords, setKeywords] = useState((initial?.keywords_any ?? []).join(", "));
  const [numberId, setNumberId] = useState<string | null>(initial?.whatsapp_config_id ?? null);
  const [channel, setChannel] = useState<ChannelChoice>(initial?.channel ?? "whatsapp");
  const { data: workspaceChannels } = useWorkspaceChannels();
  const showWebchat = webchat && showWebchatChannel(workspaceChannels, initial?.channel);
  const showMessenger = messenger && showMessengerChannel(workspaceChannels, initial?.channel);
  const [widgetId, setWidgetId] = useState(initial?.web_widget_id ?? "");
  // null until loaded; a failed load keeps the stored widget without offering others.
  const [widgets, setWidgets] = useState<{ id: string; name: string }[] | null>(null);
  useEffect(() => {
    if (!showWebchat) return;
    let cancelled = false;
    authFetch("/api/webchat/widgets", { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { widgets?: { id: string; name: string }[] }).widgets : null))
      .then((list) => { if (!cancelled && list) setWidgets(list); })
      .catch(() => { /* the widget choice is simply not offered */ });
    return () => { cancelled = true; };
  }, [showWebchat]);
  const [hours, setHours] = useState<HoursChoice>(
    initial?.within_working_hours === undefined ? "within" : initial.within_working_hours ? "within" : "outside");
  // Only the conditions the person added are shown; an empty list means "all new chats".
  const [shown, setShown] = useState<ConditionKind[]>(() => {
    const c = initial;
    if (!c) return [];
    return ([
      c.keywords_any?.length ? "keywords" : null,
      c.tags_any?.length ? "tags" : null,
      c.channel ? "channel" : null,
      c.whatsapp_config_id ? "number" : null,
      c.within_working_hours !== undefined ? "hours" : null,
    ] as (ConditionKind | null)[]).filter((k): k is ConditionKind => k !== null);
  });
  const [fieldRows, setFieldRows] = useState<FieldRow[]>(() => toFieldRows(initial?.contact_fields));
  const available: ConditionKind[] = (["keywords", "tags", "channel", "number", "hours"] as ConditionKind[])
    .filter((k) => !shown.includes(k) && (k !== "number" || numberCount > 1));
  const removeCondition = (k: ConditionKind) => {
    setShown((list) => list.filter((x) => x !== k));
    if (k === "keywords") setKeywords("");
    if (k === "tags") setTagIds([]);
    if (k === "number") setNumberId(null);
  };

  const words = keywords.split(",").map((w) => w.trim()).filter(Boolean).slice(0, MAX_KEYWORDS);
  const conditions: RoutingConditions = {
    ...(shown.includes("tags") && tagIds.length ? { tags_any: tagIds } : {}),
    ...(shown.includes("keywords") && words.length ? { keywords_any: words } : {}),
    ...(shown.includes("number") && numberId && !(shown.includes("channel") && (channel === "webchat" || channel === "messenger")) ? { whatsapp_config_id: numberId } : {}),
    ...(shown.includes("channel") ? { channel } : {}),
    ...(shown.includes("channel") && channel === "webchat" && widgetId ? { web_widget_id: widgetId } : {}),
    ...(shown.includes("hours") ? { within_working_hours: hours === "within" } : {}),
    ...(fieldRows.length ? { contact_fields: toFieldConditions(fieldRows) } : {}),
  };
  return {
    conditions, complete: conditionsComplete(shown, words, tagIds) && fieldRowsComplete(fieldRows),
    tagIds, setTagIds, keywords, setKeywords, numberId, setNumberId, channel, setChannel, showWebchat, showMessenger, widgetId, setWidgetId, widgets,
    hours, setHours, shown, setShown, fieldRows, setFieldRows, available, removeCondition,
  };
}

export function RuleConditionsFields({ editor, tags, numbers, customFields, fieldsAvailable }: {
  editor: ReturnType<typeof useRuleConditions>;
  tags: Tag[];
  numbers: ReturnType<typeof useWhatsAppNumbers>["numbers"];
  customFields: CustomField[];
  fieldsAvailable: boolean;
}) {
  const t = useTranslations("Settings.routingRules");
  const {
    tagIds, setTagIds, keywords, setKeywords, numberId, setNumberId, channel, setChannel, showWebchat, showMessenger, widgetId, setWidgetId, widgets,
    hours, setHours, shown, setShown, fieldRows, setFieldRows, available, removeCondition,
  } = editor;
  const kindLabel = (k: ConditionKind) => t(`cond.${k}`);
  const offered = available.filter((k) => k !== "tags" || tags.length > 0);
  return (
    <>
    {shown.length === 0 && fieldRows.length === 0 && <p className="text-sm text-muted-foreground">{t("whoAll")}</p>}
    {shown.map((k) => (
      <div key={k} className="space-y-1.5 rounded-xl border border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`routing-cond-${k}`} className="text-sm font-medium">{kindLabel(k)}</Label>
          <Button type="button" variant="ghost" size="icon" className="size-11 text-muted-foreground sm:size-8"
            aria-label={t("removeCondition", { name: kindLabel(k) })} onClick={() => removeCondition(k)}>
            <X className="size-4" />
          </Button>
        </div>
        {k === "keywords" && (
          <Input id="routing-cond-keywords" value={keywords} placeholder={t("keywordsPlaceholder")}
            onChange={(e) => setKeywords(e.target.value)} className="bg-muted" />
        )}
        {k === "tags" && (
          <div id="routing-cond-tags" className="flex flex-wrap gap-x-4 gap-y-2">
            {tags.map((tag) => (
              <label key={tag.id} className="flex min-h-11 cursor-pointer items-center gap-1.5 text-sm text-foreground sm:min-h-0">
                <Checkbox checked={tagIds.includes(tag.id)} onCheckedChange={(on) => setTagIds(toggleIn(tagIds, tag.id, on === true))} />
                {tag.name}
              </label>
            ))}
          </div>
        )}
        {k === "channel" && (
          <>
            <SegmentedControl<ChannelChoice> aria-label={kindLabel(k)} value={channel}
              onValueChange={(next) => { setChannel(next); if (next !== "webchat") setWidgetId(""); }}
              options={[
                { value: "whatsapp", label: t("channelWhatsapp") },
                { value: "instagram", label: t("channelInstagram") },
                ...(showWebchat ? [{ value: "webchat" as const, label: t("channelWebchat") }] : []),
                ...(showMessenger ? [{ value: "messenger" as const, label: t("channelMessenger") }] : []),
              ]} />
            {channel === "webchat" && widgets && (widgets.length > 1 || widgetId) && (
              <div className="mt-2 space-y-1.5">
                <Label htmlFor="routing-rule-widget">{t("widget")}</Label>
                <OptionSelect id="routing-rule-widget" value={widgetId} onValueChange={setWidgetId}
                  options={widgetOptions(widgets, widgetId || null, { any: t("anyWidget"), deleted: t("deletedWidget") })} />
              </div>
            )}
          </>
        )}
        {k === "number" && (
          <NumberSelect id="routing-cond-number" numbers={numbers} value={numberId} onChange={setNumberId} emptyLabel={t("anyNumber")} />
        )}
        {k === "hours" && (
          <SegmentedControl<HoursChoice> aria-label={kindLabel(k)} value={hours} onValueChange={setHours}
            options={[
              { value: "within", label: t("hoursWithin") },
              { value: "outside", label: t("hoursOutside") },
            ]} />
        )}
      </div>
    ))}
    {offered.length > 0 && (
      // The condition kinds sit right here as small buttons (no separate menu).
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t("addCondition")}</span>
        {offered.map((k) => (
          <Button key={k} type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8"
            onClick={() => setShown((list) => [...list, k])}>
            <Plus className="size-3.5" /> {kindLabel(k)}
          </Button>
        ))}
      </div>
    )}
    {(fieldsAvailable || fieldRows.length > 0) && (
      <ContactFieldRows rows={fieldRows} customFields={customFields} readOnly={!fieldsAvailable} onChange={setFieldRows} />
    )}
    </>
  );
}
