"use client";

/** "Find" (Ctrl or Command K): one box that goes to a page, a section, a block or a group of settings, and does the builder's actions. */
import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { MODULE_GROUPS, newSection, SECTION_GROUPS, SHOP_MODULE_IDS, type ShopModuleId, type ShopSectionType } from "@/lib/commerce/shop-sections";
import { cn } from "@/lib/utils";
import { partText } from "./builder-block-menu";
import { useBuilder, usePageName, useSectionName } from "./builder-context";
import { findEntries, sectionWords, type FindEntry } from "./builder-find-rules";
import { keyText } from "./builder-keys";
import { sectionPages } from "./builder-links";
import { usePageList } from "./builder-page-list";
import { mainPageOf, newId, sectionsOf, type PreviewPage } from "./builder-pages";

/** The groups of the theme's settings, as builder-theme.tsx has them. */
const THEME_GROUPS = ["colors", "type", "buttons", "wholePage", "products", "badges", "stars", "options", "cart", "fields", "windows", "small", "banner"] as const;

export interface FindActions {
  /** Puts away what stands over the page or its lists, before going somewhere. */
  onGo: () => void;
  onThemeGroup: (group: string) => void;
  /** Absent for those who cannot publish. */
  onCheck?: () => void;
  onBrowse: () => void;
  onBoard: () => void;
  onShortcuts: () => void;
}

export function FindDialog({ open, onOpenChange, ...actions }: FindActions & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="top-[8dvh] flex max-h-[80dvh] translate-y-0 flex-col gap-2 p-2 sm:max-w-lg">
        <DialogTitle className="sr-only">{t("find.open")}</DialogTitle>
        {/* Drawn only while open, so the draft is read only then. */}
        <Finder {...actions} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function useEntries({ onGo, onThemeGroup, onCheck, onBrowse, onBoard, onShortcuts }: FindActions): FindEntry[] {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, page, canEdit, canUndo, canRedo, undo, redo, setDevice, setPage, setWorkspace, select, insertSection, sections } = useBuilder();
  const pages = usePageList(), pageName = usePageName(), sectionName = useSectionName();
  const action = (id: string, label: string, run: () => void, detail?: string): FindEntry => ({ id: `action-${id}`, group: "actions", label, detail, run });
  const showModule = (id: ShopModuleId) => {
    onGo();
    setWorkspace("modules");
    select({ kind: "module", id });
    // A product page module is shown on the product page.
    const onProduct = mainPageOf(doc, page) === "product";
    if ((MODULE_GROUPS.product as readonly ShopModuleId[]).includes(id)) { if (!onProduct) setPage("product"); }
    else if (onProduct) setPage("home");
  };
  const go = (to: PreviewPage, then?: () => void) => { onGo(); setWorkspace("sections"); setPage(to); select(null); then?.(); };
  return [
    ...(canEdit && canUndo ? [action("undo", t("undo"), undo, keyText("Mod Z"))] : []),
    ...(canEdit && canRedo ? [action("redo", t("redo"), redo, keyText("Mod Shift Z"))] : []),
    ...(["desktop", "tablet", "phone"] as const).map((device) => action(device, t("find.previewSize", { size: t(device) }), () => { onGo(); setDevice(device); })),
    action("browse", t("browse.switch"), onBrowse),
    action("board", t("board.title"), onBoard),
    ...(onCheck ? [action("check", t("find.check"), onCheck)] : []),
    action("shortcuts", t("shortcuts.title"), onShortcuts, "?"),
    ...pages.map(({ value, label }): FindEntry => ({ id: `page-${value}`, group: "pages", label, run: () => go(value) })),
    ...sectionPages(doc).flatMap((on) => sectionsOf(doc, on).flatMap((section): FindEntry[] => {
      const name = sectionName(section), where = pageName(on);
      return [
        { id: `section-${section.id}`, group: "sections", label: name, detail: where, words: sectionWords(section), run: () => go(on, () => select({ kind: "section", id: section.id })) },
        ...section.items.flatMap((item, i): FindEntry[] => {
          const label = (item.ownName as string | null | undefined) ?? partText(item);
          return label ? [{ id: `block-${section.id}-${i}`, group: "blocks", label, detail: `${where}: ${name}`, words: sectionWords({ settings: item, items: [] }), run: () => go(on, () => select({ kind: "section", id: section.id, item: i })) }] : [];
        }),
      ];
    })),
    ...THEME_GROUPS.map((group): FindEntry => ({ id: `theme-${group}`, group: "settings", label: t(`themeGroups.${group}` as never), detail: t("rail.theme"), run: () => { onGo(); onThemeGroup(group); } })),
    ...SHOP_MODULE_IDS.map((id): FindEntry => ({ id: `module-${id}`, group: "settings", label: t(`modules.${id}.name` as never), detail: t("rail.modules"), words: t(`modules.${id}.hint` as never), run: () => showModule(id) })),
    ...(canEdit ? (Object.values(SECTION_GROUPS).flat() as ShopSectionType[]).map((type) => ({
      ...action(`add-${type}`, t("find.add", { name: t(`sections.${type}`) }), () => { onGo(); setWorkspace("sections"); insertSection(newSection(type, newId()), sections.length); }), words: t(`sectionHints.${type}` as never),
    })) : []),
  ];
}

function Finder({ onClose, ...actions }: FindActions & { onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const id = useId();
  const entries = useEntries(actions);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  // Without words: the actions and pages, not every section of the shop.
  const found = findEntries(query.trim() ? entries : entries.filter((e) => (e.group === "actions" && !e.id.startsWith("action-add-")) || e.group === "pages"), query);
  const active = Math.min(at, Math.max(0, found.length - 1));
  useEffect(() => { document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" }); }, [active, id]);
  const run = (entry: FindEntry | undefined) => { if (entry) { onClose(); entry.run(); } };
  return (
    <>
      <div className="relative shrink-0">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <input autoFocus role="combobox" aria-expanded aria-controls={id} aria-activedescendant={found.length ? `${id}-${active}` : undefined} aria-autocomplete="list" aria-label={t("find.open")}
          placeholder={t("find.placeholder")} value={query} onChange={(e) => { setQuery(e.target.value); setAt(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (found.length) setAt((active + (e.key === "ArrowDown" ? 1 : -1) + found.length) % found.length); }
            else if (e.key === "Enter") { e.preventDefault(); run(found[active]); }
          }}
          className="h-11 w-full rounded-lg border border-input bg-transparent ps-9 pe-3 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:text-sm" />
      </div>
      <ul id={id} role="listbox" aria-label={t("find.results")} className="min-h-0 flex-1 overflow-y-auto">
        {found.map((entry, i) => (
          <li key={entry.id} id={`${id}-${i}`} role="option" aria-selected={i === active} onPointerMove={() => setAt(i)} onClick={() => run(entry)}
            className={cn("flex min-h-9 cursor-default items-center gap-3 rounded-lg px-2.5 py-1 text-[13px] pointer-coarse:min-h-11", i === active && "bg-primary text-primary-foreground")}>
            <span className="min-w-0 flex-1 truncate">{entry.label}{entry.detail && <span className={cn("ms-2 text-xs", i === active ? "opacity-80" : "text-muted-foreground")}>{entry.detail}</span>}</span>
            <span className={cn("shrink-0 text-xs", i === active ? "opacity-80" : "text-muted-foreground")}>{t(`find.groups.${entry.group}`)}</span>
          </li>
        ))}
      </ul>
      {!found.length && <p role="status" className="px-2 py-6 text-center text-[13px] text-muted-foreground">{t("find.nothing")}</p>}
    </>
  );
}
