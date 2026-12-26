"use client";

/**
 * Settings → Audit log: who did what in the workspace, newest first, for
 * admins and owners (GET /api/audit-log). A free-text search, a person filter
 * and category chips up front; action and date range under "More filters";
 * "Load more" follows the server cursor; Export downloads the filtered trail
 * as CSV (GET /api/audit-log/export). Entries carry identifiers and counts
 * only, never secrets or message content.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Loader2, Search } from "lucide-react";

import { PageLoading } from "@/components/ui/page-loading";
import { useTranslations } from "next-intl";
import { useFormatter } from "@/lib/format/use-formatter";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { readableCode } from "@/lib/readable-code";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { authFetch } from "@/lib/auth/client";
import { cn } from "@/lib/utils";
import { SettingsPanelHead } from "../settings-panel-head";
import { DatePicker } from "@/components/ui/date-picker";

interface Entry {
  id: string;
  action: string;
  actor: { user_id: string; name: string | null } | null;
  resource_id: string | null;
  metadata: Record<string, string | number | boolean | null>;
  created_at: string;
  ip: string | null;
}
interface Page { entries: Entry[]; next_cursor: string | null; actions?: string[] }
interface Member { user_id: string; full_name: string; email: string | null }
export interface AuditFilters { q: string; category: string; actor: string; action: string; ip: string; from: string; to: string }

/** The category chips, in the prototype's order; '' is All. Ids match the server's AUDIT_CATEGORIES. */
export const AUDIT_CHIPS = ["", "team", "channels", "billing", "security", "integrations", "settings"] as const;
const EMPTY: AuditFilters = { q: "", category: "", actor: "", action: "", ip: "", from: "", to: "" };
/** The "any" choice of a filter menu (an empty filter). */
const ANY = "__any__";

/** Names an event code writes in small letters. */
const NAMES: Record<string, string> = {
  ai: "AI", api: "API", ip: "IP", url: "URL", sms: "SMS", id: "ID", csv: "CSV", crm: "CRM", mfa: "two-step sign-in", sso: "SSO", whatsapp: "WhatsApp", instagram: "Instagram",
  shopify: "Shopify", woocommerce: "WooCommerce", razorpay: "Razorpay", payu: "PayU", zoom: "Zoom", meta: "Meta", google: "Google", webchat: "website chat",
};
/** An event code in words, with names spelled as names (pure): "settings.ai_master_switch" -> "Settings AI master switch". */
export function auditWords(code: string): string {
  // "auth" and "commerce" only say which part of the app wrote the entry.
  const words = readableCode(code.replace(/^(auth|commerce)[._](?=.)/, "")).replace(/[a-z]+/gi, (word) => NAMES[word.toLowerCase()] ?? word);
  return words.charAt(0).toUpperCase() + words.slice(1);
}
const isId = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(value);

/** A complete IPv4 or IPv6 address (pure): a half-typed one is not sent, so it never causes a refusal. */
export function isIpText(value: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return value.split(".").every((n) => Number(n) <= 255 && String(Number(n)) === n);
  if (!/^[0-9a-f:.]*:[0-9a-f:.]*:[0-9a-f:.]*$/i.test(value)) return false;
  try {
    return Boolean(new URL(`http://[${value}]`));
  } catch {
    return false;
  }
}

/** Text in the IP filter that is not a complete address: it filters nothing, so Export must not look as if it did. */
export const ipIncomplete = (value: string): boolean => value.trim() !== "" && !isIpText(value.trim());

/** The IP filter, marked invalid with a hint until the address is complete. */
export function IpFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const tr = useTranslations("SettingsRedesign.audit");
  const invalid = ipIncomplete(value);
  return (
    <div className="min-w-0">
      <Input inputMode="text" value={value} maxLength={45} placeholder={tr("ip")} aria-label={tr("ip")} autoComplete="off" spellCheck={false}
        aria-invalid={invalid ? true : undefined} aria-describedby={invalid ? "audit-ip-hint" : undefined}
        onChange={(e) => onChange(e.target.value)} className="bg-card font-mono" />
      {invalid && <p id="audit-ip-hint" className="mt-1 text-xs text-muted-foreground">{tr("ipIncomplete")}</p>}
    </div>
  );
}

/** Query string for the list or the export (pure). */
export function auditQuery(filters: AuditFilters, cursor: string | null): string {
  const params = new URLSearchParams();
  if (filters.q.trim()) params.set("q", filters.q.trim().slice(0, 80));
  if (filters.category) params.set("category", filters.category);
  if (filters.actor) params.set("actor", filters.actor);
  if (filters.action) params.set("action", filters.action);
  if (isIpText(filters.ip.trim())) params.set("ip", filters.ip.trim());
  // Date inputs are local calendar days; send the whole day.
  if (filters.from) params.set("from", new Date(`${filters.from}T00:00:00`).toISOString());
  if (filters.to) params.set("to", new Date(`${filters.to}T23:59:59.999`).toISOString());
  if (cursor) params.set("cursor", cursor);
  return params.toString();
}

export function AuditLogTable({ canView }: { canView: boolean }) {
  const t = useTranslations("Settings.auditLog");
  const tr = useTranslations("SettingsRedesign.audit");
  const format = useFormatter();
  const [filters, setFilters] = useState<AuditFilters>(EMPTY);
  const [query, setQuery] = useState<AuditFilters>(EMPTY);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [actions, setActions] = useState<string[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(canView);
  const [failed, setFailed] = useState(false);
  const [exporting, setExporting] = useState(false);

  // Typing filters after a short pause; chips and selects apply at once.
  useEffect(() => {
    const id = window.setTimeout(() => setQuery(filters), filters.q === query.q && filters.ip === query.ip ? 0 : 300);
    return () => window.clearTimeout(id);
  }, [filters, query.q, query.ip]);

  // Only the latest request may update the list (a slower answer for an older search is dropped).
  const latest = useRef(0);
  const fetchPage = useCallback(async (f: AuditFilters, after: string | null) => {
    const request = ++latest.current;
    setLoading(true);
    try {
      const res = await authFetch(`/api/audit-log?${auditQuery(f, after)}`, { cache: "no-store" });
      if (!res.ok) throw new Error();
      const page = (await res.json()) as Page;
      if (request !== latest.current) return;
      setEntries((list) => (after ? [...list, ...page.entries] : page.entries));
      if (page.actions) setActions(page.actions);
      setCursor(page.next_cursor);
      setFailed(false);
    } catch {
      if (request === latest.current) setFailed(true);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!canView) return;
    void fetchPage(query, null);
  }, [canView, query, fetchPage]);

  useEffect(() => {
    if (!canView) return;
    void authFetch("/api/account/members", { cache: "no-store" })
      .then(async (res) => (res.ok ? setMembers(((await res.json()) as { members: Member[] }).members) : undefined))
      .catch(() => undefined);
  }, [canView]);

  if (!canView) return <p className="text-sm text-muted-foreground">{t("adminsOnly")}</p>;

  const memberName = (id: string) => {
    const m = members.find((x) => x.user_id === id);
    return m ? m.full_name || m.email || m.user_id : id;
  };
  const set = <K extends keyof AuditFilters>(key: K, value: AuditFilters[K]) => setFilters((f) => ({ ...f, [key]: value }));
  /** Everything the entry holds, ids included, as the row's tooltip. */
  const rawDetails = (entry: Entry) =>
    Object.entries(entry.metadata).map(([key, value]) => `${key}: ${value === null ? "-" : String(value)}`).join(" · ") || entry.resource_id || undefined;
  /** The second line: the category, then the details in words. Raw ids stay in the export. */
  const details = (entry: Entry) => [
    ...(categoryFor(entry.action) ? [tr(`chips.${categoryFor(entry.action)}`)] : []),
    ...Object.entries(entry.metadata).filter(([, value]) => value !== null && !isId(value)).map(([key, value]) =>
      typeof value === "boolean" ? (key === "on" || key === "enabled" ? tr(value ? "on" : "off") : `${auditWords(key)}: ${tr(value ? "yes" : "no")}`)
        : `${auditWords(key)}: ${typeof value === "string" && /^[a-z]+([._][a-z0-9]+)+$/.test(value) ? auditWords(value) : String(value)}`),
  ].join(" · ");
  const filtered = JSON.stringify(query) !== JSON.stringify(EMPTY);

  const exportCsv = async () => {
    setExporting(true);
    try {
      // What the fields say now, not the list's slightly later copy.
      const res = await authFetch(`/api/audit-log/export?${auditQuery(filters, null)}`, { cache: "no-store" });
      if (!res.ok) throw new Error();
      const rows = Number(res.headers.get("X-Rows") ?? "0");
      if (!rows) {
        toast.error(tr("nothingToExport"));
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast.success(res.headers.get("X-Truncated") ? tr("exportedTruncated", { count: rows }) : tr("exported", { count: rows }));
    } catch {
      toast.error(tr("exportFailed"));
    } finally {
      setExporting(false);
    }
  };

  const exportButton = (
    <Button type="button" variant="outline" onClick={() => void exportCsv()} disabled={exporting || loading || ipIncomplete(filters.ip)}>
      {exporting ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />} {tr("export")}
    </Button>
  );

  return (
    <section data-support-area="settings.audit-log" className="space-y-4">
      <SettingsPanelHead title={t("title")} description={tr("description")} note action={exportButton} />

      {/* One card: search, person, chips and More filters on a toolbar along its top, the entries below. */}
      <div className="overflow-hidden rounded-group border border-separator bg-grouped-surface">
        <div className="space-y-3 border-b border-separator px-4 py-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)]">
            <label className="relative block min-w-0">
              <span className="sr-only">{tr("search")}</span>
              <Search className="pointer-events-none absolute top-1/2 start-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input type="search" value={filters.q} maxLength={80} placeholder={tr("search")} onChange={(e) => set("q", e.target.value)} className="bg-card pl-8" />
            </label>
            <Select value={filters.actor || ANY} onValueChange={(v) => set("actor", !v || v === ANY ? "" : String(v))}>
              <SelectTrigger aria-label={tr("person")} className="min-h-11 w-full bg-card sm:min-h-9">
                <SelectValue>{(v: string) => (v === ANY ? tr("everyone") : memberName(v))}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>{tr("everyone")}</SelectItem>
                {members.map((m) => <SelectItem key={m.user_id} value={m.user_id}>{m.full_name || m.email || m.user_id}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-wrap gap-1.5" role="group" aria-label={tr("categories")}>
            {AUDIT_CHIPS.map((chip) => {
              const on = filters.category === chip;
              return (
                <button key={chip || "all"} type="button" aria-pressed={on} onClick={() => set("category", chip)}
                  className={cn(
                    "min-h-8 rounded-full border px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    on ? "border-transparent bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}>
                  {tr(`chips.${chip || "all"}`)}
                </button>
              );
            })}
          </div>

          <details className="text-sm">
            <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">{tr("moreFilters")}</summary>
            <div className="grid gap-3 pt-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="audit-action">{t("action")}</Label>
                <Select value={filters.action || ANY} onValueChange={(v) => set("action", !v || v === ANY ? "" : String(v))}>
                  <SelectTrigger id="audit-action" className="min-h-11 w-full bg-card sm:min-h-9">
                    <SelectValue>{(v: string) => (v === ANY ? t("anyAction") : auditWords(v))}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ANY}>{t("anyAction")}</SelectItem>
                    {actions.map((a) => <SelectItem key={a} value={a}>{auditWords(a)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="audit-from">{t("from")}</Label>
                <DatePicker id="audit-from" label={t("from")} value={filters.from} onChange={(v) => set("from", v)} variant="field" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="audit-to">{t("to")}</Label>
                <DatePicker id="audit-to" label={t("to")} value={filters.to} onChange={(v) => set("to", v)} variant="field" />
              </div>
              <div className="space-y-1.5">
                <Label>{tr("ip")}</Label>
                <IpFilter value={filters.ip} onChange={(v) => set("ip", v)} />
              </div>
            </div>
          </details>
        </div>

        <div>
          {failed ? (
            <InlineError message={t("loadFailed")} onRetry={() => void fetchPage(query, null)} />
          ) : entries.length === 0 && loading ? (
            <div className="p-2"><PageLoading rows={5} /></div>
          ) : entries.length === 0 ? (
            <EmptyState icon={Search} title={tr("noMatch")} body={tr("noMatchHint")}
              action={filtered ? <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => setFilters(EMPTY)}>{tr("clear")}</Button> : undefined} />
          ) : (
            <ul className="divide-y divide-border">
              {entries.map((entry) => (
                <li key={entry.id} className="grid grid-cols-1 gap-2 px-4 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,12rem)] sm:items-center sm:gap-4">
                  <div className="min-w-0">
                    <p title={entry.action} className="truncate text-sm font-medium text-foreground">{auditWords(entry.action)}</p>
                    <p title={rawDetails(entry)} className="text-[13px] break-words text-muted-foreground">
                      {details(entry)}{entry.ip ? <>{details(entry) ? " · " : ""}<bdi dir="ltr">{entry.ip}</bdi></> : null}
                    </p>
                  </div>
                  <div className="min-w-0 text-[13px] sm:text-end">
                    <p className="truncate text-foreground">{entry.actor ? entry.actor.name || t("formerMember") : t("system")}</p>
                    <p className="text-muted-foreground">{format.dateTime(new Date(entry.created_at), { dateStyle: "medium", timeStyle: "short" })}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {loading && entries.length > 0 && <Loader2 className="size-4 animate-spin text-primary" aria-label={tr("loading")} />}
        {cursor && !loading && (
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-9" onClick={() => fetchPage(query, cursor)}>{t("loadMore")}</Button>
        )}
        {(!loading || entries.length > 0) && <p className="text-xs text-muted-foreground" aria-live="polite">{tr("shown", { count: entries.length })}</p>}
      </div>
    </section>
  );
}

/** Mirrors the server's categoryOf for the row badge (pure). */
export function categoryFor(action: string): (typeof AUDIT_CHIPS)[number] {
  const rules: [Exclude<(typeof AUDIT_CHIPS)[number], "">, string[]][] = [
    ["billing", ["billing.", "plan.", "settings.billing", "subscription.", "voice.wallet.", "voice_wallet.", "voice_topup."]],
    ["team", ["team.", "member.", "membership.", "invitation.", "invite.", "role.", "permission"]],
    ["channels", ["channels.", "whatsapp", "instagram.", "webchat.", "templates.", "template."]],
    ["security", ["auth.", "support.", "mfa.", "session", "api_key", "security."]],
    ["integrations", ["integrations.", "webhook", "shopify", "woocommerce", "razorpay", "payments.", "zoom", "meta_ads", "ads.", "google"]],
    ["settings", ["settings.", "workspace.", "account.", "inbox.", "quick_repl", "tags.", "custom_fields.", "audit_log.", "voice.", "voice_line."]],
  ];
  for (const [category, prefixes] of rules) if (prefixes.some((p) => action.startsWith(p))) return category;
  return "";
}
