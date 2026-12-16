"use client";

/** The settings of a page the shop built itself (name, address, shown or hidden, menu), and how Home and own pages look in search. */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { Copy, Layers, ListPlus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { slugify } from "@/lib/commerce/catalogue/collection-rules";
import { homeListing, sectionsListing, type Listing } from "@/lib/commerce/shop-listing";
import { isCustomPageSlug, SHOP_CONTENT_LIMITS, type ShopCustomPage, type ShopSeo } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import { Field, FieldGroup, ImageInput } from "./builder-fields";
import { copyOwnPage, freeSlug, moveOwnPage, ownPageOf, removeOwnPage, setOwnPage } from "./builder-pages";
import { Shell } from "./builder-panels";

const NO_SEO: ShopSeo = { title: null, description: null, image: null };

/** How the page looks in a search result, and the three things to change there. Empty ones show what is used instead. */
function SearchFields({ value, used, path, onChange }: { value: ShopSeo; used: { title: string; description: string | null }; path: string; onChange: (next: ShopSeo, key: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const set = (patch: Partial<ShopSeo>, key: string) => onChange({ ...value, ...patch }, `seo-${key}`);
  return (
    <FieldGroup title={t("search.title")}>
      <div className="rounded-xl border border-border p-3" aria-label={t("search.preview")} role="group">
        <p className="truncate text-xs text-muted-foreground">{path}</p>
        <p className="mt-0.5 line-clamp-2 text-[15px] font-medium text-primary">{value.title ?? used.title}</p>
        <p className="mt-0.5 line-clamp-3 text-xs text-muted-foreground">{value.description ?? used.description ?? t("search.noDescription")}</p>
      </div>
      <Field id="seo-title" label={t("search.pageTitle")} hint={t("search.count", { count: (value.title ?? "").length, max: 70 })}>
        <Input id="seo-title" maxLength={70} disabled={!canEdit} value={value.title ?? ""} placeholder={used.title} onChange={(e) => set({ title: e.target.value || null }, "title")} />
      </Field>
      <Field id="seo-description" label={t("search.description")} hint={t("search.count", { count: (value.description ?? "").length, max: 170 })}>
        <Textarea id="seo-description" rows={3} maxLength={170} disabled={!canEdit} value={value.description ?? ""} placeholder={used.description ?? undefined} onChange={(e) => set({ description: e.target.value || null }, "description")} />
      </Field>
      <Field id="seo-image" label={t("search.image")} hint={t("search.imageHint")}><ImageInput id="seo-image" value={value.image} onChange={(image) => set({ image }, "image")} /></Field>
    </FieldGroup>
  );
}

/** Home in search results and shared links. */
export function ListingInspector({ onBack }: { onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, view, update } = useBuilder();
  const used: Listing = homeListing({ ...doc, seo: undefined }, theme);
  return (
    <Shell title={t("pageNames.home")} hint={t("search.homeHint")} onBack={onBack}>
      <SearchFields value={doc.seo ?? NO_SEO} used={{ title: view.preview.name, description: used.description }} path={`/s/${view.preview.handle}`} onChange={(seo, key) => update({ seo }, key)} />
    </Shell>
  );
}

export function OwnPageInspector({ id, onBack }: { id: string; onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const confirm = useConfirm();
  const { doc, view, update, canEdit, select, setPage, setWorkspace } = useBuilder();
  const page = ownPageOf(doc, `own:${id}`);
  // What is typed as the address, until it is one the shop can use.
  const [typed, setTyped] = useState<string | null>(null);
  if (!page) return null;
  const link = `/pages/${page.slug}`;
  const inMenu = doc.menu.some((m) => m.link === link);
  const address = typed ?? page.slug;
  const usable = (slug: string) => isCustomPageSlug(slug) && !doc.customPages!.some((p) => p.id !== id && p.slug === slug);

  const rename = (title: string) => {
    // The address follows the name until the owner writes an address.
    const follows = page.slug === freeSlug(doc, page.title, id) || page.slug.startsWith(slugify(page.title) || "page");
    update(follows && title.trim() ? moveOwnPage(doc, page, freeSlug(doc, title, id), { title }) : setOwnPage(doc, id, { title }), `own-title-${id}`);
  };
  const readdress = (raw: string) => {
    const slug = raw.toLowerCase().replace(/\s+/g, "-").slice(0, 60);
    setTyped(slug);
    if (usable(slug)) { update(moveOwnPage(doc, page, slug), `own-slug-${id}`); setTyped(null); }
  };
  const open = (next: { doc: typeof doc; id: string }) => { update({ customPages: next.doc.customPages }); setPage(`own:${next.id}`); select({ kind: "own", id: next.id }); };
  const remove = async () => {
    if (!(await confirm({ title: t("removePageTitle", { name: page.title }), body: t("removePageBody"), confirmLabel: t("removePage"), destructive: true }))) return;
    update(removeOwnPage(doc, page));
    setPage("home");
    select(null);
  };
  return (
    <Shell title={page.title || t("newPageName")} hint={t("ownPageHint")} onBack={onBack}>
      <FieldGroup>
        <Button type="button" variant="outline" className="w-full" onClick={() => { setPage(`own:${id}`); setWorkspace("sections"); select(null); }}><Layers />{t("editSections")}</Button>
        <Field id="own-title" label={t("pageName")}>
          <Input id="own-title" maxLength={80} disabled={!canEdit} value={page.title} aria-invalid={!page.title.trim()} onChange={(e) => rename(e.target.value)} />
        </Field>
        <Field id="own-slug" label={t("pageAddress")} hint={typed !== null && !usable(typed) ? t("addressTaken") : `/s/${view.preview.handle}/pages/${page.slug}`}>
          <Input id="own-slug" maxLength={60} disabled={!canEdit} value={address} aria-invalid={typed !== null && !usable(typed)} autoCapitalize="none" spellCheck={false} onChange={(e) => readdress(e.target.value)} onBlur={() => setTyped(null)} />
        </Field>
        <label className="flex items-center justify-between gap-3 text-[13px] font-medium">
          {t("pageShown")}
          <Switch checked={!page.hidden} disabled={!canEdit} onCheckedChange={(on) => update(setOwnPage(doc, id, { hidden: !on }))} />
        </label>
        <Field id="own-frame" label={t("pageFrame")} hint={t("pageFrameHint")}>
          <OptionSelect id="own-frame" disabled={!canEdit} value={page.frame ?? "all"}
            onValueChange={(frame) => update(setOwnPage(doc, id, { frame: frame === "all" ? undefined : frame as ShopCustomPage["frame"] }))}
            options={(["all", "logo", "none"] as const).map((value) => ({ value, label: t(`pageFrames.${value}`) }))} />
        </Field>
        {canEdit && !inMenu && doc.menu.length < SHOP_CONTENT_LIMITS.menu && (
          <Button type="button" variant="outline" size="sm" onClick={() => update({ menu: [...doc.menu, { label: page.title.slice(0, 40), link }] })}><ListPlus />{t("addToMenu")}</Button>
        )}
      </FieldGroup>
      <SearchFields value={page.seo} used={{ title: page.title, description: sectionsListing(page.sections).description }} path={`/s/${view.preview.handle}${link}`}
        onChange={(seo, key) => update(setOwnPage(doc, id, { seo }), `${key}-${id}`)} />
      {canEdit && (
        <div className="flex flex-wrap gap-1 px-3 py-3">
          {doc.customPages!.length < SHOP_CONTENT_LIMITS.customPages && (
            <Button type="button" size="sm" variant="ghost" onClick={() => open(copyOwnPage(doc, page, t("copyOf", { name: page.title }).slice(0, 80)))}><Copy />{t("duplicate")}</Button>
          )}
          <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => void remove()}><Trash2 />{t("removePage")}</Button>
        </div>
      )}
    </Shell>
  );
}
