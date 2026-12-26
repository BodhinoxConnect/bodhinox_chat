"use client";

/**
 * Feature permissions: a grid of roles x features. A feature can only be turned off for a role that has it by default;
 * it can never be turned on above the role's built-in level. Owners always keep everything; only an owner can change
 * the admin column (GET/PUT /api/account/permissions).
 *
 * PermissionsMatrix is the Permissions tab of Settings → Team members, shown while custom roles are off. With custom
 * roles on, Settings → Roles shows the same table area by area, with a chosen custom role beside the built-in ones.
 */

import { Fragment, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { ShieldCheck } from "lucide-react";
import { PageLoading } from "@/components/ui/page-loading";
import { SettingsBlock, SettingsGroup } from "../settings-row";
import { InlineError } from "@/components/ui/inline-error";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { authFetch } from "@/lib/auth/client";
import type { AccountRole } from "@/lib/auth/roles";
import { hasMinRole } from "@/lib/auth/roles";
import { AREAS } from "@/lib/auth/route-areas";
import { featureOn, featuresOf, levelOf, type PermissionsView, type RoleView } from "./role-model";

const ENDPOINT = "/api/account/permissions";
/** Message keys are flat ("campaigns_send"): next-intl reads a dot as nesting. */
export const labelKey = (permission: string) => permission.replace(".", "_");

export function usePermissions(canEdit: boolean) {
  const t = useTranslations("Settings.permissions");
  const [view, setView] = useState<PermissionsView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await authFetch(ENDPOINT, { cache: "no-store" });
      if (!res.ok) throw new Error();
      setView((await res.json()) as PermissionsView);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    if (canEdit) void load();
  }, [canEdit, load]);

  const change = async (role: AccountRole, permission: string, allowed: boolean) => {
    setBusy(`${role}:${permission}`);
    try {
      const res = await authFetch(ENDPOINT, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ role, permission, allowed }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : t("saveFailed"));
      setView(body as PermissionsView);
      toast.success(t("saved"));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("saveFailed"));
    } finally {
      setBusy(null);
    }
  };

  return { view, loadFailed, load, busy, change };
}
export type Permissions = ReturnType<typeof usePermissions>;

export function PermissionsMatrix({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations("Settings.permissions");
  const permissions = usePermissions(canEdit);
  const { view, loadFailed, load } = permissions;

  if (!canEdit) return null;

  return (
    <SettingsGroup icon={ShieldCheck} title={t("title")} footer={view ? `${t("description")} ${t("footnote")}` : t("description")}>
      <SettingsBlock>
        {loadFailed ? (
          <InlineError message={t("loadFailed")} onRetry={() => void load()} />
        ) : !view ? (
          <PageLoading rows={4} />
        ) : (
          <PermissionsTable view={view} permissions={permissions} />
        )}
      </SettingsBlock>
    </SettingsGroup>
  );
}

/** Settings → Roles: every area and feature, the built-in roles beside the chosen custom role. */
export function RolesTable({ view, permissions, roles }: { view: PermissionsView; permissions: Permissions; roles: RoleView[] }) {
  const t = useTranslations("Settings.permissions");
  const tc = useTranslations("Settings.customRoles");
  const [chosenId, setChosenId] = useState<string | null>(null);
  const chosen = roles.find((role) => role.id === chosenId) ?? roles[0];
  return (
    <SettingsGroup icon={ShieldCheck} title={tc("tableTitle")} footer={`${t("description")} ${t("footnote")}`}
      action={chosen ? (
        <Select value={chosen.id} onValueChange={(id) => { if (id) setChosenId(id); }}>
          <SelectTrigger aria-label={tc("compare")} className="min-h-11 max-w-56 sm:min-h-9">
            <SelectValue><span className="truncate">{chosen.name}</span></SelectValue>
          </SelectTrigger>
          <SelectContent>
            {roles.map((role) => <SelectItem key={role.id} value={role.id}>{role.name}</SelectItem>)}
          </SelectContent>
        </Select>
      ) : undefined}>
      <SettingsBlock><PermissionsTable view={view} permissions={permissions} byArea chosen={chosen} /></SettingsBlock>
    </SettingsGroup>
  );
}

function PermissionsTable({ view, permissions: { busy, change }, byArea = false, chosen }: {
  view: PermissionsView; permissions: Permissions; byArea?: boolean; chosen?: RoleView;
}) {
  const t = useTranslations("Settings.permissions");
  const tRoles = useTranslations("Settings.roles");
  const tc = useTranslations("Settings.customRoles");
  const row = (feature: PermissionsView["permissions"][number]) => {
    const { key, minimum_role } = feature;
    return (
      <tr key={key} className="h-11 border-b border-separator last:border-0">
        <th scope="row" className="py-2 pr-3 text-left font-normal text-foreground">
          {t(`features.${labelKey(key)}`)}
        </th>
        {view.roles.map((role) => {
          const ceiling = hasMinRole(role, minimum_role);
          const editable = ceiling && view.editable_roles.includes(role);
          return (
            <td key={role} className="px-2 py-2 text-center">
              {ceiling ? (
                <Switch
                  checked={view.matrix[role]?.[key] ?? false}
                  disabled={!editable || busy !== null}
                  onCheckedChange={(on) => change(role, key, on)}
                  aria-label={t("toggle", { feature: t(`features.${labelKey(key)}`), role: tRoles(role) })}
                />
              ) : (
                <span className="text-xs text-muted-foreground" title={t("aboveRole")}>{t("notAvailable")}</span>
              )}
            </td>
          );
        })}
        {chosen ? <td className="px-2 py-2 text-center">{tc(featureOn(chosen, feature, view) ? "yes" : "no")}</td> : null}
      </tr>
    );
  };
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[32rem] text-sm">
        <thead>
          <tr className="border-b border-separator text-left text-xs text-muted-foreground">
            <th scope="col" className="py-2 pr-3 font-medium">{t("feature")}</th>
            {view.roles.map((role) => (
              <th key={role} scope="col" className="px-2 py-2 text-center font-medium">{tRoles(role)}</th>
            ))}
            {chosen ? <th scope="col" className="max-w-32 px-2 py-2 text-center font-medium text-foreground [overflow-wrap:anywhere]">{chosen.name}</th> : null}
          </tr>
        </thead>
        <tbody>
          {!byArea ? view.permissions.map(row) : AREAS.map((area) => (
            <Fragment key={area}>
              <tr className="h-11 border-b border-separator bg-muted/40">
                <th scope="row" className="py-2 pr-3 text-left font-semibold text-foreground">{tc(`areas.${area}`)}</th>
                {view.roles.map((role) => (
                  <td key={role} className="px-2 py-2 text-center">{tc(`levels.${role === "owner" ? "admin" : role}`)}</td>
                ))}
                {chosen ? <td className="px-2 py-2 text-center font-medium">{tc(`levels.${levelOf(chosen, area)}`)}</td> : null}
              </tr>
              {featuresOf(area, view).map(row)}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
