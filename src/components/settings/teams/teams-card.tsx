"use client";

/**
 * Settings → Team members: teams. Named groups of members that routing rules
 * can target (round robin over the team) and that agents can filter the inbox
 * by ("My team"). Admins and owners manage them (GET/POST /api/teams,
 * PUT/DELETE /api/teams/[id]); everyone else does not see this card.
 * Leads (v3.2-b) show and can be named only while the server offers them (team_leads_available).
 */

import { useCallback, useEffect, useState } from "react";
import { ChevronRight, Loader2, Pencil, Plus, Trash2, UsersRound } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { PageLoading } from "@/components/ui/page-loading";
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSheetFooter } from "../settings-row";
import { InlineError } from "@/components/ui/inline-error";
import { Checkbox } from "@/components/ui/checkbox";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authFetch } from "@/lib/auth/client";
import type { AccountRole } from "@/lib/auth/roles";

interface Member { user_id: string; full_name: string; email: string | null; role: AccountRole }

/** How many message templates are limited to this team alone: deleting it opens them to everyone (v3.1-d). 0 with the switch off (404). */
async function templatesOnlyFor(teamId: string): Promise<number> {
  const res = await authFetch("/api/whatsapp/templates/organise").catch(() => null);
  const data = res?.ok ? ((await res.json().catch(() => null)) as { limits?: { team_ids: string[] }[] } | null) : null;
  return (data?.limits ?? []).filter((limit) => limit.team_ids.length === 1 && limit.team_ids[0] === teamId).length;
}

export interface TeamView { id: string; name: string; member_ids: string[]; lead_ids: string[] }

const ENDPOINT = "/api/teams";
const json = { "content-type": "application/json" };
const MAX_NAME = 80;

async function call<T>(url: string, init: RequestInit, fallback: string): Promise<T> {
  const res = await authFetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : fallback);
  return body as T;
}

export function TeamsCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Settings.teams");
  const confirm = useConfirm();
  const [teams, setTeams] = useState<TeamView[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [leadsOn, setLeadsOn] = useState(false);
  const [loading, setLoading] = useState(canEdit);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<TeamView | "new" | null>(null);

  const load = useCallback(async () => {
    try {
      const [teamRes, memberRes] = await Promise.all([
        authFetch(ENDPOINT, { cache: "no-store" }),
        authFetch("/api/account/members", { cache: "no-store" }),
      ]);
      if (!teamRes.ok || !memberRes.ok) throw new Error();
      const answer = (await teamRes.json()) as { teams: TeamView[]; team_leads_available?: boolean };
      setTeams(answer.teams);
      setLeadsOn(answer.team_leads_available === true);
      setMembers(((await memberRes.json()) as { members: Member[] }).members);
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

  if (!canEdit) return null;

  const memberName = (id: string) => {
    const member = members.find((m) => m.user_id === id);
    return member ? member.full_name || member.email || t("unknownMember") : t("unknownMember");
  };

  const remove = async (team: TeamView) => {
    const opened = await templatesOnlyFor(team.id);
    const body = opened > 0 ? t("deleteOpensTemplates", { count: opened }) : undefined;
    if (!(await confirm({ title: t("deleteConfirm", { name: team.name }), body, confirmLabel: t("delete", { name: team.name }), destructive: true }))) return;
    setBusy(true);
    try {
      await call(`${ENDPOINT}/${team.id}`, { method: "DELETE" }, t("deleteFailed"));
      setTeams((list) => list.filter((x) => x.id !== team.id));
      toast.success(t("deleted"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("deleteFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup
      icon={UsersRound}
      title={<span className="sr-only">{t("title")}</span>}
      footer={t("description")}
      action={!loading && !loadFailed ? (
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => setEditing("new")}>
          <Plus className="size-3.5" /> {t("add")}
        </Button>
      ) : undefined}
    >
      {loading ? (
        <SettingsBlock><PageLoading rows={3} /></SettingsBlock>
      ) : loadFailed ? (
        <SettingsBlock><InlineError message={t("loadFailed")} onRetry={() => void load()} /></SettingsBlock>
      ) : (
        <>
          {teams.length === 0 && (
            <SettingsBlock><p className="text-sm text-muted-foreground">{t("empty")}</p></SettingsBlock>
          )}
          {teams.map((team) => (
            <div key={team.id} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 items-center gap-1 pr-2`}>
              {/* Tapping the row edits the team; deleting sits in its more menu. */}
              <button type="button" aria-label={t("edit", { name: team.name })} disabled={busy}
                onClick={() => setEditing(team)}
                className="flex min-h-11 min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-left outline-none hover:bg-muted/60 focus-visible:bg-muted disabled:opacity-60">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground">{team.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {team.member_ids.length ? team.member_ids.map((id) => (leadsOn && team.lead_ids.includes(id) ? t("leadName", { name: memberName(id) }) : memberName(id))).join(", ") : t("noMembers")}
                  </span>
                </span>
                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/60" />
              </button>
              <SettingsMoreMenu actions={[
                { label: t("edit", { name: team.name }), icon: Pencil, disabled: busy, onSelect: () => setEditing(team) },
                { label: t("delete", { name: team.name }), icon: Trash2, destructive: true, disabled: busy, onSelect: () => void remove(team) },
              ]} />
            </div>
          ))}
          {editing && (
            <TeamDialog
              team={editing === "new" ? null : editing}
              members={members}
              leadsOn={leadsOn}
              onClose={() => setEditing(null)}
              onSaved={(saved) => {
                setTeams((list) => (list.some((x) => x.id === saved.id)
                  ? list.map((x) => (x.id === saved.id ? saved : x))
                  : [...list, saved].sort((a, b) => a.name.localeCompare(b.name))));
                setEditing(null);
              }}
            />
          )}
        </>
      )}
    </SettingsGroup>
  );
}

function TeamDialog({ team, members, leadsOn, onClose, onSaved }: {
  team: TeamView | null;
  members: Member[];
  leadsOn: boolean;
  onClose: () => void;
  onSaved: (team: TeamView) => void;
}) {
  const t = useTranslations("Settings.teams");
  const [name, setName] = useState(team?.name ?? "");
  const [selected, setSelected] = useState<string[]>(team?.member_ids ?? []);
  const [leads, setLeads] = useState<string[]>(team?.lead_ids ?? []);
  const [saving, setSaving] = useState(false);
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id));
  // Only what this person changed goes along: a rename must not undo a lead someone else named meanwhile.
  const leadsChanged = [...leads].sort().join() !== [...(team?.lead_ids ?? [])].sort().join();
  /** Only an agent who is in the team can lead it; the server refuses anyone else. */
  const canLead = (member: Member) => leadsOn && member.role === "agent" && selected.includes(member.user_id);

  const save = async () => {
    setSaving(true);
    try {
      const { team: saved } = await call<{ team: TeamView }>(team ? `${ENDPOINT}/${team.id}` : ENDPOINT, {
        method: team ? "PUT" : "POST", headers: json, body: JSON.stringify({
          name: name.trim(), member_ids: selected,
          ...(leadsOn && leadsChanged && { lead_ids: members.filter((m) => canLead(m) && leads.includes(m.user_id)).map((m) => m.user_id) }),
        }),
      }, t("saveFailed"));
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
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pr-8">
          <SheetTitle className="text-popover-foreground">{team ? t("editTitle") : t("addTitle")}</SheetTitle>
          <SheetDescription className="text-muted-foreground">{t("dialogDescription")}</SheetDescription>
        </SheetHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="team-name">{t("name")}</Label>
            <Input id="team-name" value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} className="bg-muted" />
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">{t("members")}</legend>
            <div className="divide-y divide-separator rounded-group border border-separator bg-grouped-surface px-3">
              {members.map((member) => (
                <div key={member.user_id} className="flex items-center gap-3 text-sm text-foreground">
                  <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                    <Checkbox
                      checked={selected.includes(member.user_id)}
                      onCheckedChange={(on) => {
                        setSelected((list) => toggle(list, member.user_id, on === true));
                        if (on !== true) setLeads((list) => toggle(list, member.user_id, false));
                      }}
                    />
                    <span className="min-w-0 truncate">{member.full_name || member.email}</span>
                  </label>
                  {canLead(member) && (
                    <label className="flex min-h-11 shrink-0 cursor-pointer items-center gap-2 text-muted-foreground">
                      <Checkbox aria-label={t("leadOf", { name: member.full_name || member.email || t("unknownMember") })}
                        checked={leads.includes(member.user_id)}
                        onCheckedChange={(on) => setLeads((list) => toggle(list, member.user_id, on === true))} />
                      <span aria-hidden>{t("lead")}</span>
                    </label>
                  )}
                </div>
              ))}
            </div>
            {leadsOn && <p className="text-xs text-muted-foreground">{t("leadHint")}</p>}
          </fieldset>
        </div>
        <SettingsSheetFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{t("cancel")}</Button>
          <Button type="button" onClick={save} disabled={saving || !name.trim()}>
            {saving && <Loader2 className="size-3.5 animate-spin" />} {t("save")}
          </Button>
        </SettingsSheetFooter>
      </SheetContent>
    </Sheet>
  );
}
