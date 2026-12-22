"use client";

/**
 * The builder's left side: the page's outline, the modules, the shop's pages and menus, and the published versions. The theme's look is in
 * builder-theme.tsx, adding a section in builder-picker.tsx.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  ArrowLeft, ChevronRight, CircleHelp, ClipboardPaste, Eye, EyeOff, File, FileText, House, LayoutGrid, Link2, Menu, Package, PanelBottom, PanelTop, Phone, Plus, Search, SearchX, ShieldCheck, ShoppingBag, Truck, User, Users, X, type LucideIcon,
} from "lucide-react";
import { AiSparkles } from "@/components/ui/ai-sparkles";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import {
  contentOf, isPageSlug, MODULE_GROUPS, moduleOf, pagesOn, POLICY_SLUGS, SHOP_CONTENT_LIMITS,
  type DesignedPage, type SectionStyle, type ShopModuleId, type ShopPageSlug, type ShopSection,
} from "@/lib/commerce/shop-sections";
import { AiChangeDialog } from "./builder-ai-change";
import { STEADY_MS } from "./builder-blocks";
import { AddRow, BlockOutline, Draggable, Row, ROW_TOOL, SectionNameInput, useDragWords, useSectionBlocks } from "./builder-block-list";
import { partText } from "./builder-block-menu";
import { CanvasMenu, type CanvasMenuAt } from "./builder-canvas-menu";
import { useBuilder, usePageName, useSectionName } from "./builder-context";
import { VersionName } from "./builder-drafts";
import { MODULE_ICON, SECTION_ICON } from "./builder-icons";
import { pagesWith } from "./builder-links";
import { addDesign, addOwnPage, designOf, hasMainSettings, MAIN, mainPageOf, ownPageOf, PAGE_STARTERS, placesOf, withModule, type PageStarter } from "./builder-pages";
import { SectionSketch } from "./builder-sketch";

/** `naming`: the field the title is being typed in, in its place. */
export function PanelHeader({ title, naming, hint, onBack, backLabel, children }: { title: string; naming?: ReactNode; hint?: string; onBack?: () => void; backLabel?: string; children?: ReactNode }) {
  const name = useRef<HTMLHeadingElement>(null);
  const typing = !!naming;
  // A panel that took the place of the one that was being used (a block opened, "Back") takes the focus that went with it; so does a title after it was typed.
  useEffect(() => { if (document.activeElement === document.body && navigator.userActivation?.hasBeenActive) name.current?.focus({ preventScroll: true }); }, [typing]);
  return (
    <header className="shrink-0 border-b border-border px-4 py-3">
      <div className="flex min-h-8 items-center gap-2">
        {onBack && <Button type="button" size="icon-sm" variant="ghost" className="-ml-1.5" aria-label={backLabel} onClick={onBack}><ArrowLeft /></Button>}
        {naming ?? <h2 ref={name} tabIndex={-1} data-panel-title title={title} className="min-w-0 flex-1 truncate text-[15px] font-semibold outline-none">{title}</h2>}
        {children}
      </div>
      {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
    </header>
  );
}

/** The frame of every settings panel. `closes`: it can be closed, also when it has a way back; `footer` ends the settings, and on a computer it stays in view. */
export function Shell({ title, naming, hint, onBack, closes = !onBack, actions, footer, children }: {
  title: string; naming?: ReactNode; hint?: string; onBack?: () => void; closes?: boolean; actions?: ReactNode; footer?: ReactNode; children: ReactNode;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { select } = useBuilder();
  return (
    <>
      <PanelHeader title={title} naming={naming} hint={hint} onBack={onBack} backLabel={t("backToList")}>
        {actions}
        {closes && <Button type="button" size="icon-sm" variant="ghost" aria-label={t("closeSettings")} title={t("closeSettings")} onClick={() => select(null)}><X /></Button>}
      </PanelHeader>
      {/* What gets the focus by keyboard scrolls clear of the footer, and of the tabs a section or block has at the top. */}
      <div className={cn("flex min-h-0 flex-1 scroll-pt-14 flex-col overflow-y-auto", footer && "lg:scroll-pb-16")}>
        <div className="shrink-0">{children}</div>
        {footer && <div className="mt-auto shrink-0 border-t border-border bg-card p-2 lg:sticky lg:bottom-0 lg:z-10">{footer}</div>}
      </div>
    </>
  );
}

const GroupTitle = ({ children }: { children: ReactNode }) => <h3 className="px-2 pb-1 pt-4 text-xs font-medium text-muted-foreground first:pt-1">{children}</h3>;

// ---------------------------------------------------------------------------
// Sections

/** When buyers see a section that has dates: not yet, or not any more. */
function useDates() {
  const t = useTranslations("Commerce.storeEditor");
  const { formatWith } = useWorkspaceTime();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 20_000); return () => window.clearInterval(timer); }, []);
  return (style: SectionStyle | undefined): string | null =>
    (style?.until && Date.parse(style.until) <= now ? t("dates.ended")
      : style?.from && Date.parse(style.from) > now ? t("dates.waiting", { date: formatWith(style.from, { dateStyle: "medium", timeStyle: "short" }) }) : null);
}

function SectionRow({ section, dates, open, held, onPick, onOpen }: {
  section: ShopSection; /** Why buyers do not see it now. */ dates: string | null; open: boolean | undefined; /** Was open until the last click, which may be the first of a double click: the rows stay where they are. */ held: boolean; onPick: () => void; onOpen: (open: boolean) => void;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, selection, select, sectionPage, setPage, setSection, canEdit } = useBuilder();
  const pageName = usePageName();
  const linked = pagesWith(doc, section), sign = t("linked.sign", { pages: linked.map(pageName).join(", ") });
  const blocks = useSectionBlocks(section);
  const here = selection?.kind === "section" && selection.id === section.id ? selection : null;
  const inside = !!blocks && (blocks.active !== null || blocks.addTo !== undefined);
  const expanded = !!blocks && (inside || (open ?? (!!here || held)));
  const name = useSectionName()(section);
  const [naming, setNaming] = useState(false);
  const [menu, setMenu] = useState<CanvasMenuAt | null>(null);
  const pick = () => { onPick(); select({ kind: "section", id: section.id }); setPage(sectionPage); };
  // A block's line inside the section has a menu of its own, and a field keeps the browser's.
  const openMenu = (e: React.MouseEvent) => {
    if (e.defaultPrevented || (e.target instanceof HTMLElement && e.target.closest("input, textarea"))) return;
    e.preventDefault();
    pick();
    setMenu({ x: e.clientX, y: e.clientY, id: section.id });
  };
  return (
    <Draggable id={section.id} name={name} onContextMenu={canEdit ? openMenu : undefined}>{(handle) => (<>
      <Row icon={SECTION_ICON[section.type]} label={name} detail={dates ?? partText(section.settings, ...(section.type === "blocks" ? section.items : section.items.slice(0, 1)))} active={!!here && !inside} muted={section.hidden || !!dates} onClick={pick}
        naming={naming ? <SectionNameInput section={section} onDone={() => setNaming(false)} /> : undefined} onDoubleClick={canEdit ? () => setNaming(true) : undefined}
        lead={blocks ? (
          <button type="button" aria-expanded={expanded} aria-label={`${name}: ${t("blocks")}`} onClick={() => { if (inside) pick(); onOpen(!expanded); }}
            className="grid h-9 w-6 shrink-0 place-items-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:size-11">
            <ChevronRight className={cn("size-4 transition-transform", expanded && "rotate-90")} aria-hidden />
          </button>
        ) : <Gap />}>
        {section.visitors && <span role="img" aria-label={t("visitors.sign")} title={t("visitors.sign")} className="grid size-7 shrink-0 place-items-center text-muted-foreground"><Users className="size-4" aria-hidden /></span>}
        {linked.length > 0 && <span role="img" aria-label={sign} title={sign} className="grid size-7 shrink-0 place-items-center text-muted-foreground"><Link2 className="size-4" aria-hidden /></span>}
        {canEdit && (
          <>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={section.hidden ? t("show") : t("hide")} title={section.hidden ? t("show") : t("hide")}
              className={cn(!section.hidden && cn("min-w-0 border-0 p-0 transition-none", ROW_TOOL))} onClick={() => setSection(section.id, { hidden: !section.hidden })}>{section.hidden ? <EyeOff /> : <Eye />}</Button>
            {handle}
          </>
        )}
      </Row>
      {expanded && <div className="pb-1 pl-11 pointer-coarse:pl-14"><BlockOutline blocks={blocks} /></div>}
      {menu && <CanvasMenu at={menu} onClose={() => setMenu(null)} />}
    </>)}</Draggable>
  );
}

/** Where the arrow of a line with nothing inside it would be, so every name starts at one edge. */
const Gap = () => <span aria-hidden className="w-6 shrink-0 pointer-coarse:w-11" />;

/** Which sections of the outline were opened or closed by hand; the others are open while they are selected. */
export type OpenSections = Record<string, boolean>;

const MAIN_ICON: Record<DesignedPage, LucideIcon> = {
  product: Package, catalogue: LayoutGrid, cart: ShoppingBag, search: Search, account: User, missing: SearchX,
  about: FileText, contact: Phone, faq: CircleHelp, shipping: ShieldCheck, refund: ShieldCheck, privacy: ShieldCheck, terms: ShieldCheck, track: Truck,
};

/** The main part of a page (the product, the list, the cart...) among its sections: they can be put over it or under it. */
function MainRow({ page }: { page: DesignedPage }) {
  const t = useTranslations("Commerce.storeEditor");
  const { selection, select, sectionPage, setPage, setWorkspace } = useBuilder();
  const name = t(`mainPart.${page}`);
  const open = () => {
    setPage(sectionPage);
    // The words of a store page are written in its own settings.
    select(hasMainSettings(page) ? { kind: "main" } : isPageSlug(page) ? { kind: "page", slug: page } : null);
    if (page === "cart") setWorkspace("theme");
  };
  const active = selection?.kind === "main" || (selection?.kind === "page" && selection.slug === page);
  return <Draggable id={MAIN} name={name}>{(handle) => <Row icon={MAIN_ICON[page]} label={name} lead={<Gap />} active={active} onClick={open}>{handle}{(hasMainSettings(page) || page === "cart" || isPageSlug(page)) && <Chevron />}</Row>}</Draggable>;
}

export function SectionsPanel({ onAdd, onWrite, open, onOpen }: { onAdd: (at: number) => void; onWrite: () => void; open: OpenSections; onOpen: (open: OpenSections) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, sections, sectionPage, selection, select, placeSection, setPage, copied, pasteSection, canEdit, proposal } = useBuilder();
  const own = ownPageOf(doc, sectionPage), design = designOf(doc, sectionPage), main = mainPageOf(doc, sectionPage);
  const places = placesOf(doc, sectionPage);
  const datesOf = useDates();
  const [held, setHeld] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const hold = () => {
    if (selection?.kind !== "section") return;
    setHeld(selection.id);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setHeld(null), STEADY_MS);
  };
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const end = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const to = places.indexOf(String(over.id));
    placeSection(String(active.id), places.indexOf(String(active.id)) < to ? places[to + 1] ?? null : places[to]);
  };
  const sectionName = useSectionName();
  const said = useDragWords(places, (id) => { const section = sections.find((s) => s.id === id); return section ? sectionName(section) : main ? t(`mainPart.${main}`) : ""; });
  return (
    <>
      <PanelHeader title={own?.title ?? design?.name ?? t(`pageNames.${sectionPage}` as never)} />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <GroupTitle>{t("header")}</GroupTitle>
        <Row icon={PanelTop} label={t("header")} detail={doc.theme.announcement} lead={<Gap />} active={selection?.kind === "header"} onClick={() => select({ kind: "header" })} />
        <GroupTitle>{t("tabs.sections")}</GroupTitle>
        <DndContext id="store-sections" sensors={sensors} collisionDetection={closestCenter} onDragEnd={end} accessibility={said}>
          <SortableContext items={places} strategy={verticalListSortingStrategy}>
            <ul className="space-y-0.5">{places.map((id) => {
              const section = sections.find((s) => s.id === id);
              return section ? <SectionRow key={section.id} section={section} dates={datesOf(section.style)} open={open[section.id]} held={held === section.id} onPick={hold} onOpen={(on) => onOpen({ ...open, [section.id]: on })} /> : main && <MainRow key={MAIN} page={main} />;
            })}</ul>
          </SortableContext>
        </DndContext>
        {sections.length === 0 && <p className="px-2 py-2 text-[13px] text-muted-foreground">{t(main ? "noPageSections" : "noSections")}</p>}
        {canEdit && (
          <div className="pl-6 pointer-coarse:pl-11">
            <AddRow onClick={() => { setPage(sectionPage); onAdd(sections.length); }}>{t("addSection")}</AddRow>
            {copied && <AddRow icon={ClipboardPaste} onClick={() => pasteSection(sections.length)}>{t("pasteSection")}</AddRow>}
            {sectionPage === "home" && <AddRow icon={AiSparkles} onClick={onWrite}>{t("writer.open")}</AddRow>}
            {/* One answer at a time: Undo takes back only the last one. */}
            {!proposal && <AddRow icon={AiSparkles} onClick={() => setChanging(true)}>{t("aiChange.open")}</AddRow>}
            <AiChangeDialog open={changing} onOpenChange={setChanging} />
          </div>
        )}
        <GroupTitle>{t("footer")}</GroupTitle>
        <Row icon={PanelBottom} label={t("footer")} lead={<Gap />} active={selection?.kind === "footer"} onClick={() => select({ kind: "footer" })} />
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Modules

export function ModulesPanel() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, selection, select, update, canEdit, view, page, setPage } = useBuilder();
  /** A product page module is shown on the product page. */
  const pick = (id: ShopModuleId) => {
    select({ kind: "module", id });
    const onProduct = mainPageOf(doc, page) === "product";
    if ((MODULE_GROUPS.product as readonly ShopModuleId[]).includes(id)) { if (!onProduct) setPage("product"); }
    else if (onProduct) setPage("home");
  };
  const list = (ids: readonly ShopModuleId[]) => (
      <ul className="space-y-0.5">
        {ids.map((id) => {
          const entry = moduleOf(doc.modules, id);
          const Icon = MODULE_ICON[id];
          const active = selection?.kind === "module" && selection.id === id;
          const name = t(`modules.${id}.name` as never);
          return (
            <li key={id} className={cn("flex items-center gap-2 rounded-xl pr-2 transition-colors", active ? "bg-primary-soft" : "hover:bg-muted")}>
              <button type="button" aria-current={active || undefined} onClick={() => pick(id)}
                className="flex min-w-0 flex-1 items-start gap-3 rounded-xl px-2 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <Icon className={cn("mt-0.5 size-4 shrink-0", active ? "text-primary" : "text-muted-foreground")} aria-hidden />
                <span className="min-w-0">
                  <span className={cn("block text-[13px] font-medium", active && "text-primary")}>{name}</span>
                  <span className="block text-xs text-muted-foreground">{id === "chat_button" && !view.preview.whatsappPhone ? t("chatNeedsNumber") : t(`modules.${id}.hint` as never)}</span>
                </span>
              </button>
              <Switch checked={entry.on} disabled={!canEdit} aria-label={name}
                onCheckedChange={(on) => { update(withModule(doc, page, id, on)); if (on) pick(id); }} />
            </li>
          );
        })}
      </ul>
  );
  return (
    <>
      <PanelHeader title={t("tabs.modules")} hint={t("modulesHint")} />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <GroupTitle>{t("moduleGroups.shop")}</GroupTitle>
        {list(MODULE_GROUPS.shop)}
        <GroupTitle>{t("moduleGroups.product")}</GroupTitle>
        {list(MODULE_GROUPS.product)}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Pages and menus

const PAGE_ICON: Partial<Record<ShopPageSlug, LucideIcon>> = { about: FileText, contact: Phone, faq: CircleHelp };
const Chevron = () => <ChevronRight className="mr-1 size-4 shrink-0 text-muted-foreground" aria-hidden />;

export function PagesPanel() {
  const t = useTranslations("Commerce.storeEditor");
  const tp = useTranslations("ShopPublic");
  const { doc, selection, select, setPage, setWorkspace, update, canEdit } = useBuilder();
  const [adding, setAdding] = useState(false);
  const pages = doc.customPages ?? [];
  const add = (starter: PageStarter) => {
    const next = addOwnPage(doc, starter === "blank" ? t("newPageName") : t(`starters.${starter}.name`), starter);
    update({ customPages: next.doc.customPages });
    setPage(`own:${next.id}`);
    select({ kind: "own", id: next.id });
    setAdding(false);
  };
  const designs = doc.designs ?? [];
  const addPageDesign = (kind: "product" | "catalogue") => {
    const next = addDesign(doc, kind, t(kind === "product" ? "designs.newProduct" : "designs.newList"));
    update({ designs: next.doc.designs });
    setPage(`design:${next.id}`);
    select({ kind: "design", id: next.id });
  };
  if (adding) return <StarterPicker onPick={add} onClose={() => setAdding(false)} />;
  const on = pagesOn(contentOf(doc));
  const row = (slug: ShopPageSlug, detail: string | null) => (
    <li key={slug}>
      <Row icon={PAGE_ICON[slug] ?? ShieldCheck} label={tp(`pages.${slug}`)} detail={detail} active={selection?.kind === "page" && selection.slug === slug}
        onClick={() => { select({ kind: "page", slug }); setPage(slug); }}><Chevron /></Row>
    </li>
  );
  return (
    <>
      <PanelHeader title={t("tabs.pages")} hint={t("pagesPanelHint")} onBack={() => setWorkspace("sections")} backLabel={t("backToSections")} />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <GroupTitle>{t("groupOwn")}</GroupTitle>
        <ul className="space-y-0.5">
          <li><Row icon={House} label={tp("home")} active={selection?.kind === "listing"} onClick={() => { select({ kind: "listing" }); setPage("home"); }}><Chevron /></Row></li>
          {pages.map((p) => (
            <li key={p.id}>
              <Row icon={p.hidden ? EyeOff : File} label={p.title} detail={p.hidden ? t("pageHidden") : null} muted={p.hidden} active={selection?.kind === "own" && selection.id === p.id}
                onClick={() => { select({ kind: "own", id: p.id }); setPage(`own:${p.id}`); }}><Chevron /></Row>
            </li>
          ))}
        </ul>
        {canEdit && pages.length < SHOP_CONTENT_LIMITS.customPages && (
          <Button type="button" variant="outline" className="mx-2 mt-2 w-[calc(100%-1rem)]" onClick={() => setAdding(true)}><Plus />{t("addPage")}</Button>
        )}
        <GroupTitle>{t("designs.title")}</GroupTitle>
        <p className="px-2 pb-1 text-xs text-muted-foreground">{t("designs.hint")}</p>
        <ul className="space-y-0.5">{designs.map((d) => {
          const count = d.categories.length + d.products.length + d.collections.length;
          return (
            <li key={d.id}>
              <Row icon={d.page === "product" ? Package : LayoutGrid} label={d.name || t(d.page === "product" ? "designs.newProduct" : "designs.newList")} detail={count ? t("designs.usedBy", { count }) : t("designs.unused")} active={selection?.kind === "design" && selection.id === d.id}
                onClick={() => { select({ kind: "design", id: d.id }); setPage(`design:${d.id}`); }}><Chevron /></Row>
            </li>
          );
        })}</ul>
        {canEdit && (designs.length < SHOP_CONTENT_LIMITS.designs ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button type="button" variant="outline" className="mx-2 mt-2 w-[calc(100%-1rem)]" />}><Plus />{t("designs.add")}</DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuItem onClick={() => addPageDesign("product")}><Package />{t("designs.forProducts")}</DropdownMenuItem>
              <DropdownMenuItem onClick={() => addPageDesign("catalogue")}><LayoutGrid />{t("designs.forLists")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : <p className="px-2 pt-1 text-xs text-muted-foreground">{t("designs.full", { max: SHOP_CONTENT_LIMITS.designs })}</p>)}
        <GroupTitle>{t("groupPages")}</GroupTitle>
        <ul className="space-y-0.5">{(["about", "contact", "faq"] as const).map((slug) => row(slug, on[slug] ? null : t("pageOff")))}</ul>
        <GroupTitle>{t("groupPolicies")}</GroupTitle>
        <ul className="space-y-0.5">{POLICY_SLUGS.map((slug) => row(slug, null))}</ul>
        <GroupTitle>{t("groupMenus")}</GroupTitle>
        <Row icon={Menu} label={t("menuTitle")} detail={t("linkCount", { count: doc.menu.length, max: SHOP_CONTENT_LIMITS.menu })}
          active={selection?.kind === "header"} onClick={() => select({ kind: "header" })}><Chevron /></Row>
        <Row icon={PanelBottom} label={t("footerMenu")} detail={t("linkCount", { count: doc.footer.links.length, max: SHOP_CONTENT_LIMITS.footerLinks })}
          active={selection?.kind === "footer"} onClick={() => select({ kind: "footer" })}><Chevron /></Row>
      </div>
    </>
  );
}

/** What a new page starts with, each shown by its first sections. */
function StarterPicker({ onPick, onClose }: { onPick: (starter: PageStarter) => void; onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  return (
    <>
      <PanelHeader title={t("addPage")} hint={t("startersHint")} onBack={onClose} backLabel={t("backToPages")} />
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="grid grid-cols-2 gap-2">
          {(Object.keys(PAGE_STARTERS) as PageStarter[]).map((id) => (
            <button key={id} type="button" onClick={() => onPick(id)}
              className="flex flex-col overflow-hidden rounded-xl border border-border bg-card text-left outline-none transition-colors hover:border-primary focus-visible:ring-2 focus-visible:ring-ring">
              <span className="block h-32 w-full space-y-1 overflow-hidden bg-muted/60 p-2">{PAGE_STARTERS[id].slice(0, 3).map((type) => <SectionSketch key={type} type={type} className="block w-full" />)}</span>
              <span className="px-2.5 py-2"><span className="block text-[13px] font-medium leading-tight">{t(`starters.${id}.name`)}</span><span className="mt-0.5 block text-xs text-muted-foreground">{t(`starters.${id}.hint`)}</span></span>
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// History

export function HistoryPanel() {
  const t = useTranslations("Commerce.storeEditor");
  const { view, canEdit, busy, dirty, restore, setWorkspace, versionNamed } = useBuilder();
  const { formatWith } = useWorkspaceTime();
  const confirm = useConfirm();
  // Going back replaces the draft, so a saved one that is not live yet is asked about first.
  const goBack = async (number: number) => {
    if (view.hasDraft && !(await confirm({ title: t("restoreTitle", { number }), body: t("restoreBody"), confirmLabel: t("restore"), destructive: true }))) return;
    await restore(number);
  };
  return (
    <>
      <PanelHeader title={t("tabs.history")} hint={t("historyHint")} onBack={() => setWorkspace("sections")} backLabel={t("backToSections")} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
        {dirty && view.versions.length > 0 && <p className="py-2 text-xs text-muted-foreground">{t("saveBeforeRestore")}</p>}
        {view.versions.length === 0 ? <p className="py-6 text-center text-[13px] text-muted-foreground">{t("noVersions")}</p> : (
          <ul className="divide-y divide-border">
            {view.versions.map((v, i) => (
              <li key={v.number} className="flex items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium [overflow-wrap:anywhere]">{v.name ?? t("versionN", { number: v.number })}{i === 0 && <span className="ml-1.5 font-normal text-muted-foreground">{t("liveNow")}</span>}</p>
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{v.name && `${t("versionN", { number: v.number })}, `}{formatWith(v.createdAt, { dateStyle: "medium", timeStyle: "short" })}{v.publishedBy ? `, ${v.publishedBy}` : ""}</p>
                </div>
                {canEdit && <VersionName number={v.number} name={v.name} onNamed={(name) => versionNamed(v.number, name)} />}
                {canEdit && <Button type="button" size="sm" variant="outline" disabled={!!busy || dirty} onClick={() => void goBack(v.number)}>{t("restore")}</Button>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
