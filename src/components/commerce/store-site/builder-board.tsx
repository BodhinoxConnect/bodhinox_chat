"use client";

/**
 * The page board: a small live picture of every page, in the canvas's place. A page is opened from it, and the shop's own pages and the page
 * designs are added, renamed, copied, hidden, put in order and deleted here. Each picture is drawn only when it comes near the screen.
 */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeft, ArrowRight, Copy, Ellipsis, ExternalLink, Eye, EyeOff, LayoutGrid, Package, PencilLine, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { contentOf, isPageSlug, pagesOn, SHOP_CONTENT_LIMITS } from "@/lib/commerce/shop-sections";
import { cn } from "@/lib/utils";
import { NameInput } from "./builder-block-list";
import { PagePreview } from "./builder-canvas";
import { useBuilder } from "./builder-context";
import { usePageList } from "./builder-page-list";
import { addDesign, addOwnPage, copyOwnPage, designOf, ownPageOf, PAGE_STARTERS, removeDesign, removeOwnPage, renameOwnPage, setDesign, setOwnPage, stepOwnPage, type PageStarter, type PreviewPage } from "./builder-pages";
import { ScaledShop } from "./store-preview";

export function PageBoard({ onOpen, onClose }: { onOpen: (page: PreviewPage) => void; onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const confirm = useConfirm();
  const { doc, page: shown, update, canEdit } = useBuilder();
  const pages = usePageList();
  const [renaming, setRenaming] = useState<PreviewPage | null>(null);
  const own = doc.customPages ?? [], designs = doc.designs ?? [];
  const on = pagesOn(contentOf(doc));

  const status = (page: PreviewPage): { text: string; off?: boolean } | null => {
    const mine = ownPageOf(doc, page), design = designOf(doc, page);
    if (mine) return mine.hidden ? { text: t("pageHidden"), off: true } : { text: t("board.shown") };
    if (design) {
      const count = design.categories.length + design.products.length + design.collections.length;
      return count ? { text: t("designs.usedBy", { count }) } : { text: t("designs.unused"), off: true };
    }
    if (isPageSlug(page) && (page === "about" || page === "contact" || page === "faq") && !on[page]) return { text: t("pageOff"), off: true };
    return null;
  };
  const add = (starter: PageStarter) => {
    const next = addOwnPage(doc, starter === "blank" ? t("newPageName") : t(`starters.${starter}.name`), starter);
    if (update({ customPages: next.doc.customPages })) onOpen(`own:${next.id}`);
  };
  const addPageDesign = (from: "product" | "catalogue" | `design:${string}`, name: string) => {
    const next = addDesign(doc, from, name.slice(0, 60));
    if (update({ designs: next.doc.designs })) onOpen(`design:${next.id}`);
  };
  const duplicate = (page: PreviewPage, name: string) => {
    const mine = ownPageOf(doc, page);
    if (mine) update({ customPages: copyOwnPage(doc, mine, t("copyOf", { name }).slice(0, 80)).doc.customPages });
    else if (designOf(doc, page)) update({ designs: addDesign(doc, page as `design:${string}`, t("copyOf", { name }).slice(0, 60)).doc.designs });
  };
  const remove = async (page: PreviewPage, name: string) => {
    const mine = ownPageOf(doc, page), design = designOf(doc, page);
    if (!(await confirm(mine
      ? { title: t("removePageTitle", { name }), body: t("removePageBody"), confirmLabel: t("removePage"), destructive: true }
      : { title: t("designs.removeTitle", { name }), body: t("designs.removeBody"), confirmLabel: t("designs.remove"), destructive: true }))) return;
    if (mine) update(removeOwnPage(doc, mine));
    else if (design) update({ designs: removeDesign(doc, design.id).designs });
  };
  const rename = (page: PreviewPage, name: string | undefined) => {
    const mine = ownPageOf(doc, page), design = designOf(doc, page);
    if (!name) return;
    if (mine) update(renameOwnPage(doc, mine, name));
    else if (design) update({ designs: setDesign(doc, design.id, { name }).designs });
  };
  const renamed = renaming && (ownPageOf(doc, renaming)?.title ?? designOf(doc, renaming)?.name);

  return (
    <div data-canvas className="min-h-0 flex-1 overflow-y-auto rounded-2xl border border-border bg-card p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{t("board.title")}</h2>
        <div className="flex flex-wrap gap-2">
          {canEdit && (own.length < SHOP_CONTENT_LIMITS.customPages || designs.length < SHOP_CONTENT_LIMITS.designs) && (
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button type="button" variant="outline" />}><Plus />{t("addPage")}</DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                {own.length < SHOP_CONTENT_LIMITS.customPages && (Object.keys(PAGE_STARTERS) as PageStarter[]).map((id) => <DropdownMenuItem key={id} onClick={() => add(id)}><Plus />{t(`starters.${id}.name`)}</DropdownMenuItem>)}
                {designs.length < SHOP_CONTENT_LIMITS.designs && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => addPageDesign("product", t("designs.newProduct"))}><Package />{t("designs.forProducts")}</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => addPageDesign("catalogue", t("designs.newList"))}><LayoutGrid />{t("designs.forLists")}</DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Button type="button" variant="outline" onClick={onClose}>{t("board.close")}</Button>
        </div>
      </div>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-4">
        {pages.map(({ value, label }) => {
          const mine = ownPageOf(doc, value), design = designOf(doc, value), state = status(value);
          const at = mine ? own.indexOf(mine) : -1;
          return (
            <li key={value} className={cn("overflow-hidden rounded-xl border bg-card transition-colors hover:border-foreground/30", shown === value ? "border-primary ring-1 ring-primary" : "border-border")}>
              <div className="relative">
                <ScaledShop device="desktop" className={cn("h-40 w-full", state?.off && "opacity-60")}>{() => <PagePreview on={value} />}</ScaledShop>
                {/* Over the picture, not around it: the picture has buttons of its own. */}
                <button type="button" aria-label={t("board.open", { name: label })} aria-current={shown === value ? "page" : undefined} onClick={() => onOpen(value)}
                  className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" />
              </div>
              <div className="flex min-h-12 items-center gap-1 border-t border-border py-1 ps-3 pe-1">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium" title={label}>{label}</p>
                  {state && <p className="truncate text-xs text-muted-foreground">{state.text}</p>}
                </div>
                {canEdit && (mine || design) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger render={<Button type="button" size="icon-sm" variant="ghost" aria-label={`${t("more")}: ${label}`} title={t("more")} />}><Ellipsis /></DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-56">
                      <DropdownMenuItem onClick={() => onOpen(value)}><ExternalLink />{t("linked.open")}</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setRenaming(value)}><PencilLine />{t("rename")}</DropdownMenuItem>
                      <DropdownMenuItem disabled={mine ? own.length >= SHOP_CONTENT_LIMITS.customPages : designs.length >= SHOP_CONTENT_LIMITS.designs} onClick={() => duplicate(value, label)}><Copy />{t("duplicate")}</DropdownMenuItem>
                      {mine && (
                        <>
                          <DropdownMenuItem onClick={() => update(setOwnPage(doc, mine.id, { hidden: !mine.hidden }))}>{mine.hidden ? <Eye /> : <EyeOff />}{mine.hidden ? t("show") : t("hide")}</DropdownMenuItem>
                          <DropdownMenuItem disabled={at === 0} onClick={() => update(stepOwnPage(doc, mine.id, -1))}><ArrowLeft className="rtl:rotate-180" />{t("board.earlier")}</DropdownMenuItem>
                          <DropdownMenuItem disabled={at === own.length - 1} onClick={() => update(stepOwnPage(doc, mine.id, 1))}><ArrowRight className="rtl:rotate-180" />{t("board.later")}</DropdownMenuItem>
                        </>
                      )}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onClick={() => void remove(value, label)}><Trash2 />{mine ? t("removePage") : t("designs.remove")}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <Dialog open={renaming !== null} onOpenChange={(open) => { if (!open) setRenaming(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t("rename")}</DialogTitle></DialogHeader>
          <div className="flex">
            {renaming && <NameInput max={ownPageOf(doc, renaming) ? 80 : 60} label={t("pageName")} usual={t("newPageName")} name={renamed || undefined} onName={(name) => rename(renaming, name)} onDone={() => setRenaming(null)} />}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
