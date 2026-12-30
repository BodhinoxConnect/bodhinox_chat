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
import { ArrowDown, ArrowUp, ChevronDown, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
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
  MAX_ROUTING_RULES,
  type AssignTo, type RoutingRule, type RoutingRuleInput,
} from "@/lib/inbox/routing-contract";
import { useWhatsAppNumbers } from "../numbers/use-whatsapp-numbers";
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSheetFooter } from "../settings-row";
import { PageLoading } from "@/components/ui/page-loading";
import { describeConditions, RuleConditionsFields, toggleIn, useRuleArrow, useRuleConditions, type CustomField, type Tag } from "./rule-conditions";

interface Member { user_id: string; full_name: string; email: string | null; role: string }
interface Team { id: string; name: string }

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
/** What is sent: the lead temperature always, null for none. The server refuses a save that only leaves out a stored one (v3.4-a). */
const toBody = (rule: RoutingRuleInput) => JSON.stringify({
  ...rule, conditions: { ...rule.conditions, lead_temperature: rule.conditions.lead_temperature ?? null },
});

export function RoutingRulesCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Settings.routingRules");
  const confirm = useConfirm();
  const { numbers } = useWhatsAppNumbers();
  const arrow = useRuleArrow();
  const [rules, setRules] = useState<RoutingRule[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  // v3.0-d: conditions on contact fields, offered while the server says so (ROUTING_V2_ENABLED).
  const [fieldsAvailable, setFieldsAvailable] = useState(false);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  // v3.4-a: the condition on the lead temperature, offered while the server says so, and whether chats get a score now.
  const [lead, setLead] = useState({ available: false, assessmentOn: true });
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
      const answer = (await ruleRes.json()) as { rules: RoutingRule[]; routing_v2_available?: boolean; lead_condition_available?: boolean; lead_assessment_on?: boolean };
      const fieldsOn = answer.routing_v2_available === true;
      if (fieldsOn || answer.rules.some((rule) => rule.conditions.contact_fields?.length)) {
        const fieldRes = await createClient().from("custom_fields").select("id, field_name").order("field_name");
        setCustomFields((fieldRes.data ?? []) as CustomField[]);
      }
      setFieldsAvailable(fieldsOn);
      setLead({ available: answer.lead_condition_available === true, assessmentOn: answer.lead_assessment_on !== false });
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
      { method: "PUT", headers: json, body: toBody({ ...toInput(rule), enabled }) }, t("saveFailed"));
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
                      {describeConditions(rule.conditions, tags, numbers, t)} {arrow} {assigneeSummary(rule.assign_to)}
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
                lead={lead}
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

function RuleDialog({ rule, members, teams, tags, fieldsAvailable, customFields, lead, numbers, describeAssignee, onClose, onSaved }: {
  rule: RoutingRule | null;
  members: Member[];
  teams: Team[];
  tags: Tag[];
  fieldsAvailable: boolean;
  customFields: CustomField[];
  lead: { available: boolean; assessmentOn: boolean };
  numbers: ReturnType<typeof useWhatsAppNumbers>["numbers"];
  describeAssignee: (assignTo: AssignTo) => string;
  onClose: () => void;
  onSaved: (rule: RoutingRule) => void;
}) {
  const t = useTranslations("Settings.routingRules");
  const arrow = useRuleArrow();
  const [name, setName] = useState(rule?.name ?? "");
  const editor = useRuleConditions(rule?.conditions, numbers.length, true, true, lead.available);
  const { conditions } = editor;
  const [mode, setMode] = useState<AssignTo["mode"]>(rule?.assign_to.mode ?? "member");
  const [assignees, setAssignees] = useState<string[]>(
    rule ? (rule.assign_to.mode === "member" ? [rule.assign_to.user_id] : rule.assign_to.mode === "team" ? [] : rule.assign_to.user_ids) : []);
  const [teamId, setTeamId] = useState(rule?.assign_to.mode === "team" ? rule.assign_to.team_id : teams[0]?.id ?? "");
  const [reassign, setReassign] = useState(rule?.reassign_after_minutes ? String(rule.reassign_after_minutes) : "");
  const [moreOpen, setMoreOpen] = useState(Boolean(rule?.reassign_after_minutes));
  const [saving, setSaving] = useState(false);

  const assignTo: AssignTo = mode === "member" ? { mode, user_id: assignees[0] ?? "" }
    : mode === "team" ? { mode, team_id: teamId } : { mode, user_ids: assignees };
  const ready = mode === "team" ? Boolean(teamId) : assignees.length > 0;
  const sentence = `${describeConditions(conditions, tags, numbers, t)} ${arrow} ${ready ? describeAssignee(assignTo) : t("nobodyYet")}`;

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
        { method: rule ? "PUT" : "POST", headers: json, body: toBody(input) }, t("saveFailed"));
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
            <RuleConditionsFields editor={editor} tags={tags} numbers={numbers} customFields={customFields} fieldsAvailable={fieldsAvailable}
              assessmentOn={lead.assessmentOn} />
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
          <Button type="button" onClick={save} disabled={saving || !ready || !editor.complete}>
            {saving && <Loader2 className="size-3.5 animate-spin" />} {t("save")}
          </Button>
        </SettingsSheetFooter>
      </SheetContent>
    </Sheet>
  );
}
