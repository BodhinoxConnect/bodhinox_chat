"use client";

/**
 * Settings → Inbox: routing rules. When a customer writes and no bot is
 * handling the conversation, the first enabled rule (top to bottom) whose
 * conditions all match assigns it to one member or round robin over several;
 * optionally an unanswered conversation moves on to the next member after a
 * while. Admins and owners only (GET/POST/PUT/DELETE /api/inbox/routing-rules
 * and POST /api/inbox/routing-rules/reorder).
 */

import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, Loader2, Pencil, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { OptionSelect } from "@/components/ui/option-select";
import { InlineError } from "@/components/ui/inline-error";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { authFetch } from "@/lib/auth/client";
import { createClient } from "@/lib/data/client";
import {
  CONTACT_FIELD_KEYS, FIELD_OPS, MAX_FIELD_CONDITIONS, MAX_FIELD_VALUE, MAX_KEYWORDS, MAX_ROUTING_RULES,
  type AssignTo, type ContactFieldCondition, type ContactFieldKey, type FieldOp, type RoutingRule, type RoutingRuleInput,
} from "@/lib/inbox/routing-contract";
import { NumberSelect } from "../numbers/number-select";
import { numberLabel, useWhatsAppNumbers } from "../numbers/use-whatsapp-numbers";
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSheetFooter } from "../settings-row";
import { PageLoading } from "@/components/ui/page-loading";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";

interface Member { user_id: string; full_name: string; email: string | null; role: string }
interface Tag { id: string; name: string }
interface Team { id: string; name: string }
interface CustomField { id: string; field_name: string }
type HoursChoice = "any" | "within" | "outside";
type ChannelChoice = "whatsapp" | "instagram" | "webchat";

/** Website chat (v1.2-w2) is offered while the workspace state carries it (WEBCHAT_ENABLED), or kept on a rule that has it. */
export function showWebchatChannel(state: { webchat?: unknown } | null | undefined, ruleChannel: string | undefined): boolean {
  return Boolean(state?.webchat) || ruleChannel === "webchat";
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

const ENDPOINT = "/api/inbox/routing-rules";
const json = { "content-type": "application/json" };

async function call<T>(url: string, init: RequestInit, fallback: string): Promise<T> {
  const res = await authFetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : fallback);
  return body as T;
}

const toInput = (rule: RoutingRule): RoutingRuleInput => ({
  name: rule.name, enabled: rule.enabled, conditions: rule.conditions, assign_to: rule.assign_to,
  reassign_after_minutes: rule.reassign_after_minutes,
});

export function RoutingRulesCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Settings.routingRules");
  const confirm = useConfirm();
  const { numbers } = useWhatsAppNumbers();
  const [rules, setRules] = useState<RoutingRule[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  // v3.0-d: conditions on contact fields, offered while the server says so (ROUTING_V2_ENABLED).
  const [fieldsAvailable, setFieldsAvailable] = useState(false);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [loading, setLoading] = useState(canEdit);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<RoutingRule | "new" | null>(null);

  const load = useCallback(async () => {
    try {
      const [ruleRes, memberRes, tagRes, teamRes] = await Promise.all([
        authFetch(ENDPOINT, { cache: "no-store" }),
        authFetch("/api/account/members", { cache: "no-store" }),
        createClient().from("tags").select("id,name").order("name"),
        authFetch("/api/teams", { cache: "no-store" }),
      ]);
      if (!ruleRes.ok || !memberRes.ok) throw new Error();
      const answer = (await ruleRes.json()) as { rules: RoutingRule[]; routing_v2_available?: boolean };
      const fieldsOn = answer.routing_v2_available === true;
      if (fieldsOn || answer.rules.some((rule) => rule.conditions.contact_fields?.length)) {
        const fieldRes = await createClient().from("custom_fields").select("id, field_name").order("field_name");
        setCustomFields((fieldRes.data ?? []) as CustomField[]);
      }
      setFieldsAvailable(fieldsOn);
      setRules(answer.rules);
      setMembers(((await memberRes.json()) as { members: Member[] }).members.filter((m) => m.role !== "viewer"));
      setTags((tagRes.data ?? []) as Tag[]);
      // Teams are optional here: without them the team option is simply not offered.
      setTeams(teamRes.ok ? ((await teamRes.json()) as { teams: Team[] }).teams : []);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canEdit) void load();
  }, [canEdit, load]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (rule: RoutingRule, enabled: boolean) => run(async () => {
    const { rule: saved } = await call<{ rule: RoutingRule }>(`${ENDPOINT}/${rule.id}`,
      { method: "PUT", headers: json, body: JSON.stringify({ ...toInput(rule), enabled }) }, t("saveFailed"));
    setRules((list) => list.map((r) => (r.id === saved.id ? saved : r)));
  });

  const move = (index: number, delta: number) => run(async () => {
    const ids = rules.map((r) => r.id);
    [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
    const { rules: saved } = await call<{ rules: RoutingRule[] }>(`${ENDPOINT}/reorder`,
      { method: "POST", headers: json, body: JSON.stringify({ ids }) }, t("saveFailed"));
    setRules(saved);
  });

  const remove = (rule: RoutingRule) => run(async () => {
    if (!(await confirm({ title: t("deleteConfirm", { name: rule.name }), confirmLabel: t("delete"), destructive: true }))) return;
    await call(`${ENDPOINT}/${rule.id}`, { method: "DELETE" }, t("deleteFailed"));
    setRules((list) => list.filter((r) => r.id !== rule.id));
    toast.success(t("deleted"));
  });

  const memberName = (id: string) => {
    const member = members.find((m) => m.user_id === id);
    return member ? member.full_name || member.email || t("unknownMember") : t("unknownMember");
  };
  const assigneeSummary = (assignTo: AssignTo) => assignTo.mode === "member"
    ? memberName(assignTo.user_id)
    : assignTo.mode === "team"
      ? t("teamSummary", { team: teams.find((team) => team.id === assignTo.team_id)?.name ?? t("unknownTeam") })
      : t("roundRobinSummary", { names: assignTo.user_ids.map(memberName).join(", ") });

  return (
    <SettingsGroup
      title={t("title")}
      footer={t("description")}
      action={canEdit && !loading && !loadFailed && rules.length < MAX_ROUTING_RULES ? (
        <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || members.length === 0} onClick={() => setEditing("new")}>
          <Plus className="size-3.5" /> {t("add")}
        </Button>
      ) : undefined}
    >
        {!canEdit ? (
          <SettingsBlock><p className="text-xs text-muted-foreground">{t("adminsOnly")}</p></SettingsBlock>
        ) : loading ? (
          <SettingsBlock><PageLoading rows={2} /></SettingsBlock>
        ) : loadFailed ? (
          <SettingsBlock><InlineError message={t("loadFailed")} onRetry={() => void load()} /></SettingsBlock>
        ) : (
          <>
            {rules.length === 0 && <SettingsBlock><p className="text-sm text-muted-foreground">{t("empty")}</p></SettingsBlock>}
            {/* The switch is each rule's control; edit, reorder and delete sit in its more menu. */}
            <ol>
              {rules.map((rule, i) => (
                <li key={rule.id} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 items-center gap-3 px-4 py-2.5`}>
                  <Switch checked={rule.enabled} disabled={busy} onCheckedChange={(on) => toggle(rule, on)}
                    aria-label={t("enabledLabel", { name: rule.name })} />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium break-words text-foreground">{i + 1}. {rule.name}</p>
                    <p className="text-xs break-words text-muted-foreground">
                      {describeConditions(rule.conditions, tags, numbers, t)} → {assigneeSummary(rule.assign_to)}
                      {rule.reassign_after_minutes ? ` · ${t("reassignSummary", { minutes: rule.reassign_after_minutes })}` : ""}
                    </p>
                  </div>
                  <SettingsMoreMenu actions={[
                    { label: t("edit"), icon: Pencil, disabled: busy, onSelect: () => setEditing(rule) },
                    { label: t("moveUp"), icon: ArrowUp, disabled: busy || i === 0, onSelect: () => void move(i, -1) },
                    { label: t("moveDown"), icon: ArrowDown, disabled: busy || i === rules.length - 1, onSelect: () => void move(i, 1) },
                    { label: t("delete"), icon: Trash2, destructive: true, disabled: busy, onSelect: () => void remove(rule) },
                  ]} />
                </li>
              ))}
            </ol>
            {editing && (
              <RuleDialog
                rule={editing === "new" ? null : editing}
                members={members}
                teams={teams}
                tags={tags}
                fieldsAvailable={fieldsAvailable}
                customFields={customFields}
                numbers={numbers}
                describeAssignee={assigneeSummary}
                onClose={() => setEditing(null)}
                onSaved={(saved) => {
                  setRules((list) => (list.some((r) => r.id === saved.id) ? list.map((r) => (r.id === saved.id ? saved : r)) : [...list, saved]));
                  setEditing(null);
                }}
              />
            )}
          </>
        )}
    </SettingsGroup>
  );
}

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

type ConditionKind = "keywords" | "tags" | "channel" | "number" | "hours";

/** An added words or tags condition with nothing in it would be left out, and the rule would match every new chat. */
export const conditionsComplete = (shown: readonly ConditionKind[], words: readonly string[], tagIds: readonly string[]): boolean =>
  (!shown.includes("keywords") || words.length > 0) && (!shown.includes("tags") || tagIds.length > 0);

/** One plain line for a rule's conditions: "New chats · mention refund · on WhatsApp". */
function describeConditions(
  c: RoutingRule["conditions"],
  tags: Tag[],
  numbers: ReturnType<typeof useWhatsAppNumbers>["numbers"],
  t: ReturnType<typeof useTranslations<"Settings.routingRules">>,
): string {
  const parts: string[] = [];
  if (c.keywords_any?.length) parts.push(t("sumMention", { words: c.keywords_any.join(", ") }));
  if (c.tags_any?.length) parts.push(t("sumTagged", { tags: c.tags_any.map((id) => tags.find((x) => x.id === id)?.name ?? "?").join(", ") }));
  if (c.channel) parts.push(t("sumOn", { channel: c.channel === "whatsapp" ? t("channelWhatsapp") : c.channel === "webchat" ? t("channelWebchat") : t("channelInstagram") }));
  if (c.whatsapp_config_id) {
    const n = numbers.find((x) => x.id === c.whatsapp_config_id);
    parts.push(t("sumNumber", { number: n ? numberLabel(n, tn(t)) : "?" }));
  }
  if (c.within_working_hours !== undefined) parts.push(c.within_working_hours ? t("sumWithin") : t("sumOutside"));
  if (c.contact_fields?.length) parts.push(t("fieldsSummary", { count: c.contact_fields.length }));
  return [parts.length ? t("sumNewChats") : t("whoAll"), ...parts].join(" · ");
}

// numberLabel wants a translator for "unnamedNumber"; reuse the rule namespace's own copy of that phrase.
const tn = (t: ReturnType<typeof useTranslations<"Settings.routingRules">>) =>
  (_key: "unnamedNumber", values: { phoneNumberId: string }) => t("unnamedNumber", values);

function RuleDialog({ rule, members, teams, tags, fieldsAvailable, customFields, numbers, describeAssignee, onClose, onSaved }: {
  rule: RoutingRule | null;
  members: Member[];
  teams: Team[];
  tags: Tag[];
  fieldsAvailable: boolean;
  customFields: CustomField[];
  numbers: ReturnType<typeof useWhatsAppNumbers>["numbers"];
  describeAssignee: (assignTo: AssignTo) => string;
  onClose: () => void;
  onSaved: (rule: RoutingRule) => void;
}) {
  const t = useTranslations("Settings.routingRules");
  const [name, setName] = useState(rule?.name ?? "");
  const [tagIds, setTagIds] = useState<string[]>(rule?.conditions.tags_any ?? []);
  const [keywords, setKeywords] = useState((rule?.conditions.keywords_any ?? []).join(", "));
  const [numberId, setNumberId] = useState<string | null>(rule?.conditions.whatsapp_config_id ?? null);
  const [channel, setChannel] = useState<ChannelChoice>(rule?.conditions.channel ?? "whatsapp");
  const { data: workspaceChannels } = useWorkspaceChannels();
  const showWebchat = showWebchatChannel(workspaceChannels, rule?.conditions.channel);
  const [widgetId, setWidgetId] = useState(rule?.conditions.web_widget_id ?? "");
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
    rule?.conditions.within_working_hours === undefined ? "within" : rule.conditions.within_working_hours ? "within" : "outside");
  // Only the conditions the person added are shown; an empty list means "all new chats".
  const [shown, setShown] = useState<ConditionKind[]>(() => {
    const c = rule?.conditions;
    if (!c) return [];
    return ([
      c.keywords_any?.length ? "keywords" : null,
      c.tags_any?.length ? "tags" : null,
      c.channel ? "channel" : null,
      c.whatsapp_config_id ? "number" : null,
      c.within_working_hours !== undefined ? "hours" : null,
    ] as (ConditionKind | null)[]).filter((k): k is ConditionKind => k !== null);
  });
  const [fieldRows, setFieldRows] = useState<FieldRow[]>(() => toFieldRows(rule?.conditions.contact_fields));
  const [mode, setMode] = useState<AssignTo["mode"]>(rule?.assign_to.mode ?? "member");
  const [assignees, setAssignees] = useState<string[]>(
    rule ? (rule.assign_to.mode === "member" ? [rule.assign_to.user_id] : rule.assign_to.mode === "team" ? [] : rule.assign_to.user_ids) : []);
  const [teamId, setTeamId] = useState(rule?.assign_to.mode === "team" ? rule.assign_to.team_id : teams[0]?.id ?? "");
  const [reassign, setReassign] = useState(rule?.reassign_after_minutes ? String(rule.reassign_after_minutes) : "");
  const [moreOpen, setMoreOpen] = useState(Boolean(rule?.reassign_after_minutes));
  const [saving, setSaving] = useState(false);

  const toggleIn = (list: string[], id: string, on: boolean) => (on ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id));
  const available: ConditionKind[] = (["keywords", "tags", "channel", "number", "hours"] as ConditionKind[])
    .filter((k) => !shown.includes(k) && (k !== "tags" || tags.length > 0) && (k !== "number" || numbers.length > 1));
  const kindLabel = (k: ConditionKind) => t(`cond.${k}`);
  const removeCondition = (k: ConditionKind) => {
    setShown((list) => list.filter((x) => x !== k));
    if (k === "keywords") setKeywords("");
    if (k === "tags") setTagIds([]);
    if (k === "number") setNumberId(null);
  };

  const words = keywords.split(",").map((w) => w.trim()).filter(Boolean).slice(0, MAX_KEYWORDS);
  const conditions: RoutingRule["conditions"] = {
    ...(shown.includes("tags") && tagIds.length ? { tags_any: tagIds } : {}),
    ...(shown.includes("keywords") && words.length ? { keywords_any: words } : {}),
    ...(shown.includes("number") && numberId && !(shown.includes("channel") && channel === "webchat") ? { whatsapp_config_id: numberId } : {}),
    ...(shown.includes("channel") ? { channel } : {}),
    ...(shown.includes("channel") && channel === "webchat" && widgetId ? { web_widget_id: widgetId } : {}),
    ...(shown.includes("hours") ? { within_working_hours: hours === "within" } : {}),
    ...(fieldRows.length ? { contact_fields: toFieldConditions(fieldRows) } : {}),
  };
  const assignTo: AssignTo = mode === "member" ? { mode, user_id: assignees[0] ?? "" }
    : mode === "team" ? { mode, team_id: teamId } : { mode, user_ids: assignees };
  const ready = mode === "team" ? Boolean(teamId) : assignees.length > 0;
  const sentence = `${describeConditions(conditions, tags, numbers, t)} → ${ready ? describeAssignee(assignTo) : t("nobodyYet")}`;

  const save = async () => {
    setSaving(true);
    try {
      const input: RoutingRuleInput = {
        // The name is optional to fill in: without one, the rule is named after what it does.
        name: (name.trim() || sentence).slice(0, 120),
        enabled: rule?.enabled ?? true,
        conditions,
        assign_to: assignTo,
        reassign_after_minutes: reassign.trim() ? Number(reassign) : null,
      };
      const { rule: saved } = await call<{ rule: RoutingRule }>(rule ? `${ENDPOINT}/${rule.id}` : ENDPOINT,
        { method: rule ? "PUT" : "POST", headers: json, body: JSON.stringify(input) }, t("saveFailed"));
      toast.success(t("saved"));
      onSaved(saved);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent size="lg" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pr-8">
          <SheetTitle className="text-popover-foreground">{rule ? t("editTitle") : t("addTitle")}</SheetTitle>
          <SheetDescription className="text-muted-foreground">{t("dialogDescription")}</SheetDescription>
        </SheetHeader>

        {/* What the rule does, in one plain line, updated as it is filled in. */}
        <p role="status" className="rounded-xl bg-primary/8 px-3 py-2.5 text-sm font-medium text-foreground">{sentence}</p>

        <div className="space-y-5">
          <section className="space-y-2" aria-labelledby="routing-which">
            <h3 id="routing-which" className="text-sm font-semibold text-foreground">{t("whichTitle")}</h3>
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
            {available.length > 0 && (
              // The condition kinds sit right here as small buttons (no separate menu).
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">{t("addCondition")}</span>
                {available.map((k) => (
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
          </section>

          <section className="space-y-2" aria-labelledby="routing-who">
            <h3 id="routing-who" className="text-sm font-semibold text-foreground">{t("whoTitle")}</h3>
            <SegmentedControl<AssignTo["mode"]> aria-label={t("assignMode")} value={mode}
              onValueChange={(next) => { setMode(next); setAssignees(assignees.slice(0, 1)); }}
              options={[
                { value: "member", label: t("modeMember") },
                { value: "round_robin", label: t("modeRoundRobin") },
                ...((teams.length > 0 || mode === "team") ? [{ value: "team" as const, label: t("modeTeam") }] : []),
              ]} />
            <p className="text-xs text-muted-foreground">{t(`modeHint.${mode}`)}</p>
            {mode === "team" ? (
              <Select value={teamId || null} onValueChange={(v) => { if (v) setTeamId(String(v)); }}>
                <SelectTrigger aria-label={t("team")} className="min-h-11 w-full bg-card sm:min-h-9">
                  <SelectValue placeholder={t("team")}>{(v: string | null) => teams.find((team) => team.id === v)?.name ?? t("team")}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}
                </SelectContent>
              </Select>
            ) : (
              <div className="space-y-1 rounded-xl border border-border p-2">
                {members.map((member) => (
                  <label key={member.user_id} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-1 text-sm text-foreground hover:bg-muted/60 sm:min-h-9">
                    <Checkbox
                      checked={assignees.includes(member.user_id)}
                      onCheckedChange={(on) => setAssignees(mode === "member"
                        ? (on === true ? [member.user_id] : [])
                        : toggleIn(assignees, member.user_id, on === true))}
                    />
                    <span className="min-w-0 truncate">{member.full_name || member.email}</span>
                  </label>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-3">
            <button type="button" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}
              className="flex min-h-11 items-center gap-1.5 rounded-md text-sm font-medium text-[color-mix(in_srgb,var(--primary)_80%,black)] focus-visible:outline-2 focus-visible:outline-primary sm:min-h-8 dark:text-primary">
              <ChevronDown className={`size-4 transition-transform ${moreOpen ? "rotate-180" : ""}`} aria-hidden /> {t("moreOptions")}
            </button>
            {moreOpen && (
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="routing-rule-name">{t("nameOptional")}</Label>
                  <Input id="routing-rule-name" value={name} maxLength={120} placeholder={sentence} onChange={(e) => setName(e.target.value)} className="bg-muted" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="routing-rule-reassign">{t("reassign")}</Label>
                  <Input id="routing-rule-reassign" type="number" inputMode="numeric" min={1} max={10080} step={1}
                    placeholder={t("off")} value={reassign} onChange={(e) => setReassign(e.target.value)} className="bg-muted sm:max-w-[10rem]" />
                  <p className="text-xs text-muted-foreground">{t("reassignHint")}</p>
                </div>
              </div>
            )}
          </section>
        </div>
        <SettingsSheetFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{t("cancel")}</Button>
          <Button type="button" onClick={save} disabled={saving || !ready || !conditionsComplete(shown, words, tagIds) || !fieldRowsComplete(fieldRows)}>
            {saving && <Loader2 className="size-3.5 animate-spin" />} {t("save")}
          </Button>
        </SettingsSheetFooter>
      </SheetContent>
    </Sheet>
  );
}
