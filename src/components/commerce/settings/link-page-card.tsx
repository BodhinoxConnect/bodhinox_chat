"use client";

/**
 * Commerce → Settings → Marketing → Link page (store plan Phase 8, batch 6): the shop's link-in-bio page at /s/<handle>/links. A short
 * bio, up to 12 links (plain http or https addresses, in the order shown) and up to 6 featured products. Admins edit; agents read.
 * The page follows the shop's theme and its password or coming-soon lock.
 * fix-h, only when the GET carries it (same switch): a workspace without an address claims one here with the first save that turns the
 * page on (never renamed here), and a page public without a shop, not yet, still public once the shop is unpublished, or closed with a locked shop, says so.
 * Backlog 307: the page's own title, description and picture for search and shared links, in the fields of a category or collection.
 * v2.4-e1, only when the GET carries it (LINK_PAGE_V2_ENABLED on): the workspace's own link cap (max_links: 100 with link_page_plus).
 * Backlog 302, only when the GET carries it (LINK_PAGE_GALLERY_ENABLED on): the page's own gallery.
 * Backlog 297, only when the GET carries it (PAGE_DESIGN_ENABLED on): the look of the buttons and a video behind the page.
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cleanLinkUrl, LINK_PAGE_LIMITS, type PageLink } from "@/lib/commerce/link-page-limits";
import type { LinkPageView } from "@/lib/commerce/link-page";
import { ListingArtFields, listingArtBody, listingArtValues } from "@/components/commerce/catalogue-admin/listing-art-fields";
import { LoadFailedCard, useCardLoad } from "./card-load";
import { LinkPageDesignFields } from "./link-page-design-fields";
import { LinkPageGalleryFields, type GalleryRefusal } from "./link-page-gallery-fields";

/** Whether the address field shows: no address yet, the page is being turned on, and the plan allows a page without a shop. */
const choosesHandle = (page: LinkPageView) => page.handle === null && page.enabled && page.standalone_allowed === true;

const designBody = (page: LinkPageView | null) => page?.design && { buttons: page.design.buttons, video: page.design.video?.id ?? null, phones: page.design.phones };
const galleryBody = (page: LinkPageView | null) => page?.gallery?.map(({ id, alt }) => ({ id, alt }));

/**
 * What Save sends. The address goes only with a save that turns the page on, so a draft never claims one. The gallery and the look go only when they
 * differ from the ones the server gave (`saved`), so an older tab never undoes another admin's change to them.
 */
export function linkPageBody(page: LinkPageView, handle: string, saved: LinkPageView | null) {
  const gallery = galleryBody(page), design = designBody(page);
  return { enabled: page.enabled, bio: page.bio, links: page.links, featured_product_ids: page.featured_product_ids, ...listingArtBody(listingArtValues(page)),
    ...(gallery && JSON.stringify(gallery) !== JSON.stringify(galleryBody(saved)) ? { gallery } : {}),
    ...(design && JSON.stringify(design) !== JSON.stringify(designBody(saved)) ? { design } : {}), ...(choosesHandle(page) ? { handle } : {}) };
}

/** The gallery item a refused save names (`gallery.<n>.id` or `.alt`), by the list that was sent. */
export function galleryRefusal(page: LinkPageView, field: unknown): GalleryRefusal | null {
  const [, n, part] = /^gallery\.(\d+)\.(id|alt)$/.exec(String(field)) ?? [];
  const item = page.gallery?.[Number(n)];
  return item ? { id: item.id, part: part as GalleryRefusal["part"] } : null;
}

/** Before the store is set up (standaloneOnly) the card shows only when the page works without a shop: the switch is on. */
export const linkPageShown = (page: LinkPageView, standaloneOnly: boolean) => !standaloneOnly || page.handle !== undefined;

export function LinkPageCard({ canEdit, standaloneOnly = false }: { canEdit: boolean; standaloneOnly?: boolean }) {
  const t = useTranslations("Commerce.settings.marketing.linkPage");
  const te = useTranslations("Commerce.settings.errors");
  const [page, setPage] = useState<LinkPageView | null>(null);
  const [saved, setSaved] = useState<LinkPageView | null>(null);
  const [refused, setRefused] = useState<GalleryRefusal | null>(null);
  const [products, setProducts] = useState<{ id: string; name: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [handle, setHandle] = useState("");

  const { failed, load } = useCardLoad(useCallback(async () => {
    const res = await authFetch("/api/commerce/link-page", { cache: "no-store" });
    if (res.ok) {
      const loaded = ((await res.json()) as { page: LinkPageView }).page;
      setPage(loaded);
      setSaved(loaded);
      setHandle(loaded.handle_suggestion ?? "");
    }
    return res;
  }, []));
  useEffect(() => {
    authFetch("/api/commerce/shop/products?status=published&limit=100", { cache: "no-store" })
      .then(async (res) => { if (res.ok) setProducts(((await res.json()) as { products: { id: string; name: string }[] }).products); }).catch(() => undefined);
  }, []);
  if (!page) return failed && !standaloneOnly ? <LoadFailedCard title={t("title")} onRetry={() => void load()} /> : null;
  if (!linkPageShown(page, standaloneOnly)) return null;

  const save = async () => {
    setBusy(true);
    setRefused(null);
    const res = await authFetch("/api/commerce/link-page", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(linkPageBody(page, handle, saved)),
    }).catch(() => null);
    setBusy(false);
    const data = (await res?.json().catch(() => ({}))) as { page?: LinkPageView; code?: string; field?: string } | undefined;
    if (!res?.ok || !data?.page) { setRefused(galleryRefusal(page, data?.field)); toast.error(data?.code && te.has(data.code as never) ? te(data.code as never) : te("invalid")); return; }
    setPage(data.page);
    setSaved(data.page);
    toast.success(t("saved"));
  };

  return <LinkPageForm page={page} products={products} handle={handle} canEdit={canEdit} busy={busy} refused={refused}
    onChange={(next) => { if (next.gallery !== page.gallery) setRefused(null); setPage(next); }} onHandle={setHandle} onSave={save} />;
}

export function LinkPageForm({ page, products, handle, canEdit, busy, refused, onChange, onHandle, onSave }: {
  page: LinkPageView; products: { id: string; name: string }[]; handle: string; canEdit: boolean; busy: boolean; refused?: GalleryRefusal | null;
  onChange: (page: LinkPageView) => void; onHandle: (handle: string) => void; onSave: () => void;
}) {
  const t = useTranslations("Commerce.settings.marketing.linkPage");
  const set = (patch: Partial<LinkPageView>) => onChange({ ...page, ...patch });
  const setLink = (i: number, patch: Partial<PageLink>) => set({ links: page.links.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  const linksOk = page.links.every((l) => l.label.trim() && cleanLinkUrl(l.url));
  const maxLinks = page.max_links ?? LINK_PAGE_LIMITS.links;
  // Search engines are told not to list a page that stands without a shop.
  const alone = page.standalone_allowed === true && page.shop_published === false && !page.shop_locked;
  // Absent (switch off) shows nothing.
  const note = page.standalone_allowed === false ? (page.shop_published ? null : "standaloneLocked")
    : !page.handle || !page.enabled ? null
    : page.shop_locked ? "standaloneClosed"
    : page.shop_published ? "standaloneStays" : page.url ? "standaloneHint" : "standaloneSave";

  return (
    <Card id="link-page">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <CardDescription>{t("hint")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-start gap-2">
          <Checkbox id="lp-enabled" checked={page.enabled} disabled={!canEdit} onCheckedChange={(v) => set({ enabled: v === true })} />
          <Label htmlFor="lp-enabled" className="text-sm font-medium leading-snug">{t("enabled")}</Label>
        </div>
        {choosesHandle(page) && (
          <div className="space-y-1">
            <Label htmlFor="lp-handle">{t("handle")}</Label>
            <Input id="lp-handle" maxLength={40} autoCapitalize="none" spellCheck={false} disabled={!canEdit} value={handle}
              aria-describedby="lp-handle-hint" onChange={(e) => onHandle(e.target.value.toLowerCase())} />
            <p id="lp-handle-hint" className="break-words text-xs text-muted-foreground">
              {t("handleHint", { example: `${window.location.origin}/s/${handle.trim() || page.handle_suggestion || "my-shop"}/links` })}
            </p>
          </div>
        )}
        {note && <p className="text-xs text-muted-foreground">{t(note)}</p>}
        {page.url && <p className="text-xs text-muted-foreground">{t("address")} <a className="underline" href={page.url} target="_blank" rel="noopener noreferrer">{page.url}</a></p>}
        <div className="space-y-1">
          <Label htmlFor="lp-bio">{t("bio")}</Label>
          <Textarea id="lp-bio" rows={3} maxLength={LINK_PAGE_LIMITS.bio} disabled={!canEdit} value={page.bio ?? ""} onChange={(e) => set({ bio: e.target.value || null })} />
        </div>
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{t("links")}</h3>
          {page.max_links !== undefined && <p className="text-xs text-muted-foreground">{t("linksMax", { max: maxLinks })}</p>}
          {page.links.map((l, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[1fr_2fr_auto]">
              <Input aria-label={t("linkLabel")} maxLength={LINK_PAGE_LIMITS.label} disabled={!canEdit} value={l.label} onChange={(e) => setLink(i, { label: e.target.value })} />
              <Input aria-label={t("linkUrl")} inputMode="url" maxLength={LINK_PAGE_LIMITS.url} disabled={!canEdit} value={l.url} placeholder="https://"
                aria-invalid={l.url !== "" && !cleanLinkUrl(l.url)} onChange={(e) => setLink(i, { url: e.target.value })} />
              {canEdit && <Button type="button" variant="ghost" size="sm" aria-label={t("removeLink")} onClick={() => set({ links: page.links.filter((_, j) => j !== i) })}><Trash2 className="size-4" /></Button>}
            </div>
          ))}
          {canEdit && (
            <Button type="button" variant="outline" size="sm" disabled={page.links.length >= maxLinks}
              onClick={() => set({ links: [...page.links, { label: "", url: "" }] })}><Plus className="size-4" />{t("addLink")}</Button>
          )}
          {!linksOk && <p className="text-xs text-red-700">{t("linkInvalid")}</p>}
        </div>
        {page.design && <LinkPageDesignFields design={page.design} canEdit={canEdit} onChange={(design) => set({ design })} />}
        {page.gallery && <LinkPageGalleryFields items={page.gallery} refused={refused} canEdit={canEdit} onChange={(gallery) => set({ gallery })} />}
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{t("featured", { max: LINK_PAGE_LIMITS.featured })}</h3>
          <div className="flex flex-wrap gap-1">
            {products.map((p) => {
              const on = page.featured_product_ids.includes(p.id);
              const full = !on && page.featured_product_ids.length >= LINK_PAGE_LIMITS.featured;
              return (
                <button key={p.id} type="button" aria-pressed={on} disabled={!canEdit || full}
                  onClick={() => set({ featured_product_ids: on ? page.featured_product_ids.filter((id) => id !== p.id) : [...page.featured_product_ids, p.id] })}
                  className={`rounded-full border px-2 py-0.5 text-xs disabled:opacity-50 ${on ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground"}`}>
                  {p.name}
                </button>
              );
            })}
            {products.length === 0 && <span className="text-xs text-muted-foreground">{t("noProducts")}</span>}
          </div>
        </div>
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{t("sharing")}</h3>
          <p className="text-xs text-muted-foreground">{t(alone ? "sharingAlone" : "sharingHint")}</p>
          <ListingArtFields idPrefix="lp" readOnly={!canEdit} value={listingArtValues(page)} onChange={(next) => set({
            image: next.image || null, image_url: next.imageUrl || null, seo_title: next.seoTitle || null, seo_description: next.seoDescription || null })} />
        </div>
        {canEdit && (
          <Button onClick={onSave} disabled={busy || !linksOk}>
            {busy && <Loader2 className="size-4 animate-spin" />}{t("save")}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
