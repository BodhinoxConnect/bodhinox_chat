"use client";

/**
 * Commerce → Online store: the theme in use as a live picture, the setup steps that are left, the theme
 * library, and the shop's details (address and link, ordering, who can see it, redirects) as rows that each
 * open their own dialog. Sections, colors, menus and pages are edited in the builder
 * (/commerce/store/editor), which publishes through a draft; using a theme here also only changes that draft.
 * Admins edit; agents read (the API and RLS enforce the same rule). Every value is validated again on the server.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { ChevronRight, Circle, ExternalLink, TriangleAlert } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { useCan } from "@/hooks/use-can";
import { Button, buttonVariants } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { ShopBrandingCard } from "./shop-branding-card";
import { ShopDomainCard } from "./shop-domain-card";
import { PageHeader } from "@/components/ui/page-header";
import { FeatureLocked } from "@/components/billing/feature-locked";
import { Skeleton } from "@/components/dashboard/skeleton";
import type { ChecklistItem, ShopSiteView } from "@/lib/commerce/shop-site";
import type { ShopDocument } from "@/lib/commerce/shop-sections";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import { currentTheme } from "@/lib/commerce/shop-theme-library";
import { cn } from "@/lib/utils";
import { RedirectsSheet, useRedirects } from "./redirects-card";
import { ShopAccessDialog, useShopAccess } from "./shop-access-card";
import { CurrentThemeCard, type ShopStatus } from "./store-current-theme";
import { AddressDialog, OrderingDialog, smsCodesStopped } from "./store-dialogs";
import { ThemeGallery } from "./theme-gallery";

type Detail = "address" | "ordering" | "access" | "redirects";
/** Where the setup steps and links from other pages point, and what opens there. */
const ANCHORS: Record<string, Detail> = { "#publish": "address", "#ordering": "ordering" };
const EDITOR = "/commerce/store/editor";
const THEME_API = "/api/commerce/store-site/theme";
const headerButton = "min-h-11 sm:min-h-9";

const readTheme = async (): Promise<ThemeEditorView | "error"> => {
  const res = await authFetch(THEME_API, { cache: "no-store" }).catch(() => null);
  return res?.ok ? (await res.json()) as ThemeEditorView : "error";
};

export function StoreSitePanel() {
  const t = useTranslations("Commerce.storeSite");
  const tl = useTranslations("Commerce.storeThemes");
  const te = useTranslations("Commerce.settings.errors");
  const router = useRouter();
  const canEdit = useCan("edit-settings");
  const [view, setView] = useState<ShopSiteView | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [planLocked, setPlanLocked] = useState(false);
  const [theme, setTheme] = useState<ThemeEditorView | "error" | null>(null);
  const [open, setOpen] = useState<Detail | null>(null);
  const { access, setAccess, reload: reloadAccess } = useShopAccess();
  const { redirects, reload: reloadRedirects } = useRedirects();

  const load = useCallback(() => authFetch("/api/commerce/store-site", { cache: "no-store" })
    .then(async (res) => {
      // 402: the plan does not include the online store (the shell usually shows this first).
      if (res.status === 402) return setPlanLocked(true);
      if (!res.ok) throw new Error(String(res.status));
      setView((await res.json()) as ShopSiteView);
      setLoadError(false);
      const anchor = window.location.hash;
      if (ANCHORS[anchor]) setOpen(ANCHORS[anchor]);
      // The page was still loading when the browser looked for the anchor.
      if (anchor) requestAnimationFrame(() => document.getElementById(anchor.slice(1))?.scrollIntoView({ block: "center" }));
    })
    .catch(() => setLoadError(true)), []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let live = true;
    void readTheme().then((next) => { if (live) setTheme(next); });
    return () => { live = false; };
  }, []);

  if (planLocked) return <div className="space-y-4"><FeatureLocked feature="storefront" /><ShopDomainCard canEdit={canEdit} locked /></div>;
  if (loadError) return <div data-support-area="commerce.store"><InlineError message={t("loadError")} onRetry={() => void load()} /></div>;
  if (!view) return (
    <div className="mx-auto w-full max-w-5xl space-y-6" role="status" aria-label={t("loading")}>
      <Skeleton className="h-9 w-48" /><Skeleton className="aspect-[2/1] w-full rounded-xl" /><Skeleton className="h-48 w-full rounded-xl" />
    </div>
  );

  const { site } = view;
  const close = () => {
    setOpen(null);
    // Closing a dialog a link opened: a reload must not open it again.
    if (ANCHORS[window.location.hash]) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  };

  const saveSite = async (next: ShopSiteView["site"]): Promise<boolean> => {
    const res = await authFetch("/api/commerce/store-site", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedVersion: next.version, handle: next.handle, published: next.published,
        whatsappConfigId: next.whatsappConfigId, whatsappPhone: next.whatsappPhone, otpTemplateId: next.otpTemplateId,
        ...(next.otpSmsTemplateId === undefined ? {} : { otpSmsTemplateId: next.otpSmsTemplateId }),
      }),
    }).catch(() => null);
    const data = (await res?.json().catch(() => ({}))) as (ShopSiteView & { code?: string; field?: string }) | undefined;
    if (!res?.ok || !data) {
      const code = data?.code && te.has(data.code as never) ? data.code : "invalid";
      toast.error(data?.field === "otpSmsTemplateId" ? t("smsInvalid") : data?.field ? `${te(code as never)} (${data.field})` : te(code as never));
      return false;
    }
    setView(data);
    toast.success(t("saved"));
    // The address shows in the theme's preview, in the redirects and (the first time) unlocks the other rows.
    void Promise.all([readTheme().then(setTheme), reloadAccess(), reloadRedirects()]);
    return true;
  };

  /** Saves the theme as the draft, with the same version check as the builder, then opens the builder. */
  const saveTheme = async (document: ShopDocument) => {
    if (!theme || theme === "error") return;
    const res = await authFetch(THEME_API, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account: theme.accountId, expectedDraftVersion: theme.draftVersion, document }),
    }).catch(() => null);
    if (!res?.ok) {
      const data = (await res?.json().catch(() => ({}))) as { code?: string } | undefined;
      toast.error(data?.code && te.has(data.code as never) ? te(data.code as never) : te("invalid"));
      if (res?.status === 409) setTheme(await readTheme());
      return;
    }
    const preset = currentTheme(document);
    if (preset) toast.success(t("themeSaved", { name: tl(`themes.${preset.id}.name` as never) }));
    router.push(EDITOR);
  };

  const status: ShopStatus = !site.published ? "hidden" : !access || access.mode === "open" ? "live" : access.mode;
  const left = view.checklist.filter((item) => !item.done);
  const number = view.numbers.find((n) => n.id === site.whatsappConfigId);
  const way = site.otpTemplateId && site.whatsappPhone ? t("withCode") : site.otpTemplateId ? t("codeOnly") : site.whatsappPhone ? t("chatOnly") : null;
  const chat = number && site.whatsappPhone;
  const ordering = site.otpSmsTemplateId ? t(smsCodesStopped(view) ? "smsStopped" : chat ? "smsAndChat" : "smsOnly")
    : number && way ? `${way} · ${number.name ?? site.whatsappPhone ?? ""}${number.connected ? "" : ` (${t("disconnected")})`}` : t("orderingOff");
  const themeReady = theme && theme !== "error" && theme.ready ? theme : null;
  const detailButton = (detail: Detail, ready: boolean) => (
    <Button type="button" variant="outline" size="sm" className="min-h-11 shrink-0 sm:min-h-8" disabled={!ready} aria-haspopup="dialog"
      aria-label={`${canEdit ? t("change") : t("view")}: ${t(`rows.${detail}`)}`} onClick={() => setOpen(detail)}>
      {canEdit ? t("change") : t("view")}
    </Button>
  );

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-8" data-support-area="commerce.store">
      <PageHeader className="mb-0" titleInBar title={t("title")} primaryAction={(
        <>
          {site.saved && site.published && (
            <a href={site.url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: "outline", className: headerButton })}>
              <ExternalLink className="size-4" aria-hidden />{t("openShop")}
            </a>
          )}
          {site.saved
            ? <Link href={EDITOR} className={buttonVariants({ className: headerButton })}>{t("openEditor")}</Link>
            : canEdit && <Button type="button" className={headerButton} onClick={() => setOpen("address")}>{t("setAddress")}</Button>}
        </>
      )}>
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t("subtitle")}</p>
      </PageHeader>

      {!site.saved ? (
        <section id="template" className="rounded-group border border-separator bg-grouped-surface px-4 py-5 sm:px-6">
          <h2 className="text-base font-semibold">{t("startTitle")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t("editorNeedsSave")}</p>
        </section>
      ) : theme === "error" ? (
        <section id="template" className="rounded-group border border-separator bg-grouped-surface">
          <InlineError onRetry={() => { setTheme(null); void readTheme().then(setTheme); }} />
        </section>
      ) : themeReady ? <CurrentThemeCard view={themeReady} status={status} /> : <Skeleton className="aspect-[2/1] w-full rounded-xl" />}

      {left.length > 0 && <SetupCard left={left} total={view.checklist.length} smsCodes={!!view.otpSmsTemplates} onOpen={setOpen} />}

      {themeReady && (
        <section aria-labelledby="store-themes" className="space-y-4">
          <div>
            <h2 id="store-themes" className="text-lg font-semibold">{t("libraryTitle")}</h2>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t("libraryHint")}</p>
          </div>
          <ThemeGallery view={themeReady} doc={themeReady.draft} canEdit={canEdit} compact onUse={(doc) => void saveTheme(doc)} />
        </section>
      )}

      <section aria-labelledby="store-details" className="space-y-3">
        <h2 id="store-details" className="text-lg font-semibold">{t("detailsTitle")}</h2>
        {view.limits.length > 0 && (
          <div role="status" className="flex gap-2.5 text-sm">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            <div>
              <p className="font-medium">{t("limits.title")}</p>
              <ul className="mt-0.5 space-y-0.5 text-muted-foreground">
                {view.limits.map((hit) => <li key={hit.key}>{t(`limits.${hit.key}`, { limit: hit.limit })}</li>)}
              </ul>
            </div>
          </div>
        )}
        <div className="overflow-hidden rounded-group border border-separator bg-grouped-surface">
          <DetailRow id="publish" label={t("rows.address")} value={site.saved ? `${site.url.replace(/^https?:\/\//, "")}${site.published ? "" : ` (${t("notPublished")})`}` : t("noAddress")}
            action={detailButton("address", true)} />
          <DetailRow id="ordering" label={t("rows.ordering")} value={ordering} action={detailButton("ordering", site.saved)} />
          <DetailRow id="access" label={t("rows.access")} value={access ? t(`access.modes.${access.mode}`) : "–"} action={detailButton("access", site.saved && !!access)} />
          <DetailRow id="redirects" label={t("rows.redirects")} value={redirects ? t("redirectCount", { count: redirects.rules.length }) : "–"}
            action={detailButton("redirects", site.saved && !!redirects)} />
        </div>
      </section>

      {/* v1.4-f: the shop on its own domain; v1.4-g: without the Bodhinox name. Each card shows only while its switch is on. */}
      <ShopDomainCard canEdit={canEdit} />
      {view.branding && <ShopBrandingCard branding={view.branding} shopSaved={view.site.saved} canEdit={canEdit}
        onSaved={(branding) => setView((now) => now && { ...now, branding })} />}

      {open === "address" && <AddressDialog view={view} canEdit={canEdit} onSave={saveSite} onClose={close} />}
      {open === "ordering" && site.saved && <OrderingDialog view={view} canEdit={canEdit} onSave={saveSite} onClose={close} />}
      {open === "access" && access && <ShopAccessDialog access={access} canEdit={canEdit} onSaved={setAccess} onClose={close} />}
      {open === "redirects" && redirects && <RedirectsSheet redirects={redirects} canEdit={canEdit} onChanged={reloadRedirects} onClose={close} />}
    </div>
  );
}

/** Only the steps that are left, with how far the setup is. */
function SetupCard({ left, total, smsCodes, onOpen }: { left: ChecklistItem[]; total: number; smsCodes: boolean; onOpen: (detail: Detail) => void }) {
  const t = useTranslations("Commerce.storeSite");
  const done = total - left.length;
  const row = "flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-muted/60 sm:px-6";
  return (
    <section aria-labelledby="store-setup" className="overflow-hidden rounded-group border border-separator bg-grouped-surface">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 pb-3 pt-4 sm:px-6">
        <h2 id="store-setup" className="text-base font-semibold">{t("checklistTitle")}</h2>
        <span className="text-sm text-muted-foreground">{t("checklistProgress", { done, total })}</span>
        <span className="h-1.5 w-full overflow-hidden rounded-full bg-muted sm:ml-auto sm:w-40" aria-hidden>
          <span className="block h-full rounded-full bg-primary" style={{ width: `${(done / total) * 100}%` }} />
        </span>
      </div>
      <ul className="divide-y divide-separator border-t border-separator">
        {left.map((item) => {
          // The look is chosen once the shop has an address, so both of those steps start there.
          const detail = item.key === "template" ? "address" : ANCHORS[item.href];
          const content = (
            <><Circle className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0 flex-1">{t(smsCodes && item.key === "ordering" ? "checklist.orderingSms" : `checklist.${item.key}`)}</span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden /></>
          );
          return (
            <li key={item.key}>
              {detail ? <button type="button" className={row} onClick={() => onOpen(detail)}>{content}</button> : <Link href={item.href} className={row}>{content}</Link>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function DetailRow({ id, label, value, action }: { id: string; label: string; value: string; action: ReactNode }) {
  return (
    <div id={id} className={cn("flex items-center gap-4 px-4 py-3.5 sm:px-6", "not-first:border-t not-first:border-separator")}>
      <div className="min-w-0 flex-1 sm:grid sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-6">
        <p className="text-sm font-medium">{label}</p>
        <p className="mt-0.5 break-words text-sm text-muted-foreground [overflow-wrap:anywhere] sm:mt-0">{value}</p>
      </div>
      {action}
    </div>
  );
}
