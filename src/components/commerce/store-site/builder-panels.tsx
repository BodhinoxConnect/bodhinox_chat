"use client";

/**
 * The builder's left side: the page's outline with the section picker, the modules, the shop's pages and menus, and the
 * published versions. The theme's look is in builder-theme.tsx.
 */
import { useDeferredValue, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import {
  ArrowLeft, ChevronRight, CircleHelp, ClipboardPaste, Eye, EyeOff, File, FileText, House, Menu, Package, PanelBottom, PanelTop, Phone, Plus, Search, ShieldCheck, ShoppingBag, Sparkles, Trash2, X, type LucideIcon,
} from "lucide-react";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  contentOf, MODULE_GROUPS, moduleOf, newSection, pagesOn, POLICY_SLUGS, SECTION_GROUPS, SHOP_CONTENT_LIMITS,
  type SectionGroup, type ShopModuleId, type ShopPageSlug, type ShopSection, type ShopSectionType,
} from "@/lib/commerce/shop-sections";
import { AddRow, BlockOutline, Draggable, partText, Row, ROW_TOOL, useSectionBlocks } from "./builder-block-list";
import { useBuilder } from "./builder-context";
import { MODULE_ICON, SECTION_ICON } from "./builder-icons";
import { addOwnPage, newId, ownPageOf, PAGE_STARTERS, type PageStarter } from "./builder-pages";
import { SectionSketch } from "./builder-sketch";
import { SectionWriter, useSectionWriter } from "./builder-writer";

export function PanelHeader({ title, hint, onBack, backLabel, children }: { title: string; hint?: string; onBack?: () => void; backLabel?: string; children?: ReactNode }) {
  const name = useRef<HTMLHeadingElement>(null);
  // A panel that took the place of the one that was being used (a block opened, "Back") takes the focus that went with it.
  useEffect(() => { if (document.activeElement === document.body && navigator.userActivation?.hasBeenActive) name.current?.focus({ preventScroll: true }); }, []);
  return (
    <header className="shrink-0 border-b border-border px-4 py-3">
      <div className="flex min-h-8 items-center gap-2">
        {onBack && <Button type="button" size="icon-sm" variant="ghost" className="-ml-1.5" aria-label={backLabel} onClick={onBack}><ArrowLeft /></Button>}
        <h2 ref={name} tabIndex={-1} className="min-w-0 flex-1 truncate text-[15px] font-semibold outline-none">{title}</h2>
        {children}
      </div>
      {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
    </header>
  );
}

/** The frame of every settings panel. `closes`: it can be closed, also when it has a way back; `footer` ends the settings, and on a computer it stays in view. */
export function Shell({ title, hint, onBack, closes = !onBack, actions, footer, children }: {
  title: string; hint?: string; onBack?: () => void; closes?: boolean; actions?: ReactNode; footer?: ReactNode; children: ReactNode;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { select } = useBuilder();
  return (
    <>
      <PanelHeader title={title} hint={hint} onBack={onBack} backLabel={t("backToList")}>
        {actions}
        {closes && <Button type="button" size="icon-sm" variant="ghost" aria-label={t("closeSettings")} title={t("closeSettings")} onClick={() => select(null)}><X /></Button>}
      </PanelHeader>
      {/* What gets the focus by keyboard scrolls clear of the footer. */}
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto", footer && "lg:scroll-pb-16")}>
        <div className="shrink-0">{children}</div>
        {footer && <div className="mt-auto shrink-0 border-t border-border bg-card p-2 lg:sticky lg:bottom-0 lg:z-10">{footer}</div>}
      </div>
    </>
  );
}

const GroupTitle = ({ children }: { children: ReactNode }) => <h3 className="px-2 pb-1 pt-4 text-xs font-medium text-muted-foreground first:pt-1">{children}</h3>;

// ---------------------------------------------------------------------------
// Sections

function SectionRow({ section, open, onOpen }: { section: ShopSection; open: boolean | undefined; onOpen: (open: boolean) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { selection, select, sectionPage, setPage, setSection, canEdit } = useBuilder();
  const blocks = useSectionBlocks(section);
  const here = selection?.kind === "section" && selection.id === section.id ? selection : null;
  const inside = !!blocks && (blocks.active !== null || blocks.addTo !== undefined);
  const expanded = !!blocks && (inside || (open ?? !!here));
  const name = t(`sections.${section.type}`);
  const pick = () => { select({ kind: "section", id: section.id }); setPage(sectionPage); };
  return (
    <Draggable id={section.id} name={name}>{(handle) => (<>
      <Row icon={SECTION_ICON[section.type]} label={name} detail={partText(section.settings, ...section.items.slice(0, 1))} active={!!here && !inside} muted={section.hidden} onClick={pick}
        lead={blocks ? (
          <button type="button" aria-expanded={expanded} aria-label={`${name}: ${t("blocks")}`} onClick={() => { if (inside) pick(); onOpen(!expanded); }}
            className="grid h-9 w-6 shrink-0 place-items-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:size-11">
            <ChevronRight className={cn("size-4 transition-transform", expanded && "rotate-90")} aria-hidden />
          </button>
        ) : <Gap />}>
        {canEdit && (
          <>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={section.hidden ? t("show") : t("hide")} title={section.hidden ? t("show") : t("hide")}
              className={cn(!section.hidden && cn("min-w-0 border-0 p-0 transition-none", ROW_TOOL))} onClick={() => setSection(section.id, { hidden: !section.hidden })}>{section.hidden ? <EyeOff /> : <Eye />}</Button>
            {handle}
          </>
        )}
      </Row>
      {expanded && <div className="pb-1 pl-11 pointer-coarse:pl-14"><BlockOutline blocks={blocks} /></div>}
    </>)}</Draggable>
  );
}

/** Where the arrow of a line with nothing inside it would be, so every name starts at one edge. */
const Gap = () => <span aria-hidden className="w-6 shrink-0 pointer-coarse:w-11" />;

/** Which sections of the outline were opened or closed by hand; the others are open while they are selected. */
export type OpenSections = Record<string, boolean>;

export function SectionsPanel({ onAdd, onWrite, open, onOpen }: { onAdd: (at: number) => void; onWrite: () => void; open: OpenSections; onOpen: (open: OpenSections) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, sections, sectionPage, selection, select, setPage, setWorkspace, moveSection, copied, pasteSection, canEdit } = useBuilder();
  const own = ownPageOf(doc, sectionPage);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const end = ({ active, over }: DragEndEvent) => {
    if (over) moveSection(sections.findIndex((s) => s.id === active.id), sections.findIndex((s) => s.id === over.id));
  };
  return (
    <>
      <PanelHeader title={own ? own.title : t(`pageNames.${sectionPage}` as never)} />
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <GroupTitle>{t("header")}</GroupTitle>
        <Row icon={PanelTop} label={t("header")} detail={doc.theme.announcement} lead={<Gap />} active={selection?.kind === "header"} onClick={() => select({ kind: "header" })} />
        <GroupTitle>{t("tabs.sections")}</GroupTitle>
        {sectionPage !== "home" && !own && (
          <Row icon={sectionPage === "cart" ? ShoppingBag : Package} label={t(`mainPart.${sectionPage}` as never)} lead={<Gap />}
            onClick={() => { select(null); setPage(sectionPage); setWorkspace(sectionPage === "product" ? "modules" : "theme"); }}><Chevron /></Row>
        )}
        <DndContext id="store-sections" sensors={sensors} collisionDetection={closestCenter} onDragEnd={end}>
          <SortableContext items={sections.map((s) => s.id)} strategy={verticalListSortingStrategy}>
            <ul className="space-y-0.5">{sections.map((section) => <SectionRow key={section.id} section={section} open={open[section.id]} onOpen={(on) => onOpen({ ...open, [section.id]: on })} />)}</ul>
          </SortableContext>
        </DndContext>
        {sections.length === 0 && <p className="px-2 py-2 text-[13px] text-muted-foreground">{t(sectionPage === "home" || own ? "noSections" : "noPageSections")}</p>}
        {canEdit && (
          <div className="pl-6 pointer-coarse:pl-11">
            <AddRow onClick={() => { setPage(sectionPage); onAdd(sections.length); }}>{t("addSection")}</AddRow>
            {copied && <AddRow icon={ClipboardPaste} onClick={() => pasteSection(sections.length)}>{t("pasteSection")}</AddRow>}
            {sectionPage === "home" && <AddRow icon={Sparkles} onClick={onWrite}>{t("writer.open")}</AddRow>}
          </div>
        )}
        <GroupTitle>{t("footer")}</GroupTitle>
        <Row icon={PanelBottom} label={t("footer")} lead={<Gap />} active={selection?.kind === "footer"} onClick={() => select({ kind: "footer" })} />
      </div>
    </>
  );
}

/** Every section type with a drawing, in groups, with a search. */
export function SectionPicker({ at, onClose }: { at: number; onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, insertSection, update } = useBuilder();
  const writer = useSectionWriter(null, (section) => { insertSection(section, at); onClose(); });
  const [query, setQuery] = useState("");
  const wanted = useDeferredValue(query.trim().toLowerCase());
  const groups = (Object.keys(SECTION_GROUPS) as SectionGroup[]).map((id) => ({
    id,
    types: (SECTION_GROUPS[id] as readonly ShopSectionType[])
      .filter((type) => !wanted || `${t(`sections.${type}`)} ${t(`sectionHints.${type}` as never)}`.toLowerCase().includes(wanted)),
  })).filter((g) => g.types.length);
  return (
    <>
      <PanelHeader title={t("addSection")} onBack={onClose} backLabel={t("backToSections")} />
      <div className="relative shrink-0 px-4 pt-3">
        <Search className="pointer-events-none absolute left-7 top-5 size-4 text-muted-foreground" aria-hidden />
        <Input autoFocus type="search" className="pl-9" aria-label={t("searchSections")} placeholder={t("searchSections")} value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {!wanted && <div className="pt-3"><SectionWriter writer={writer} /></div>}
        {!wanted && !!doc.saved?.length && (
          <section>
            <h3 className="pb-2 pt-4 text-[13px] font-semibold">{t("keptSections")}</h3>
            <ul className="space-y-1.5">
              {doc.saved.map(({ id, name, section }) => (
                <li key={id} className="flex items-center gap-1 rounded-xl border border-border pr-1">
                  <button type="button" onClick={() => { insertSection({ ...structuredClone(section), id: newId() }, at); onClose(); }}
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 text-left text-[13px] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <SectionSketch type={section.type} className="block w-10 shrink-0" />
                    <span className="min-w-0 flex-1"><span className="block truncate font-medium">{name}</span><span className="block truncate text-xs text-muted-foreground">{t(`sections.${section.type}`)}</span></span>
                  </button>
                  <Button type="button" size="icon-sm" variant="ghost" aria-label={t("dropKept", { name })} title={t("dropKept", { name })}
                    onClick={() => { const rest = doc.saved!.filter((s) => s.id !== id); update({ saved: rest.length ? rest : undefined }); }}><Trash2 /></Button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {groups.map(({ id, types }) => (
          <section key={id}>
            <h3 className="pb-2 pt-4 text-[13px] font-semibold">{t(`sectionGroups.${id}` as never)}</h3>
            <div className="grid grid-cols-2 gap-2">
              {types.map((type) => (
                <button key={type} type="button" title={t(`sectionHints.${type}` as never)} onClick={() => { insertSection(newSection(type, newId()), at); onClose(); }}
                  className="flex flex-col overflow-hidden rounded-xl border border-border bg-card text-left outline-none transition-colors hover:border-primary focus-visible:ring-2 focus-visible:ring-ring">
                  <span className="block w-full bg-muted/60 p-2"><SectionSketch type={type} className="block w-full" /></span>
                  <span className="px-2.5 py-2 text-[13px] font-medium leading-tight">{t(`sections.${type}`)}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
        {groups.length === 0 && <p className="pt-6 text-center text-[13px] text-muted-foreground">{t("noSectionFound")}</p>}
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
    if ((MODULE_GROUPS.product as readonly ShopModuleId[]).includes(id)) setPage("product");
    else if (page === "product") setPage("home");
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
                onCheckedChange={(on) => { update({ modules: { ...doc.modules, [id]: { ...entry, on } } }); if (on) pick(id); }} />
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
  const { doc, selection, select, setPage, update, canEdit } = useBuilder();
  const [adding, setAdding] = useState(false);
  const pages = doc.customPages ?? [];
  const add = (starter: PageStarter) => {
    const next = addOwnPage(doc, starter === "blank" ? t("newPageName") : t(`starters.${starter}.name`), starter);
    update({ customPages: next.doc.customPages });
    setPage(`own:${next.id}`);
    select({ kind: "own", id: next.id });
    setAdding(false);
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
      <PanelHeader title={t("tabs.pages")} hint={t("pagesPanelHint")} />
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
  const { view, canEdit, busy, dirty, restore } = useBuilder();
  const { formatWith } = useWorkspaceTime();
  const confirm = useConfirm();
  // Going back replaces the draft, so a saved one that is not live yet is asked about first.
  const goBack = async (number: number) => {
    if (view.hasDraft && !(await confirm({ title: t("restoreTitle", { number }), body: t("restoreBody"), confirmLabel: t("restore"), destructive: true }))) return;
    await restore(number);
  };
  return (
    <>
      <PanelHeader title={t("tabs.history")} hint={t("historyHint")} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
        {dirty && view.versions.length > 0 && <p className="py-2 text-xs text-muted-foreground">{t("saveBeforeRestore")}</p>}
        {view.versions.length === 0 ? <p className="py-6 text-center text-[13px] text-muted-foreground">{t("noVersions")}</p> : (
          <ul className="divide-y divide-border">
            {view.versions.map((v, i) => (
              <li key={v.number} className="flex items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium">{t("versionN", { number: v.number })}{i === 0 && <span className="ml-1.5 font-normal text-muted-foreground">{t("liveNow")}</span>}</p>
                  <p className="truncate text-xs text-muted-foreground">{formatWith(v.createdAt, { dateStyle: "medium", timeStyle: "short" })}{v.publishedBy ? `, ${v.publishedBy}` : ""}</p>
                </div>
                {canEdit && <Button type="button" size="sm" variant="outline" disabled={!!busy || dirty} onClick={() => void goBack(v.number)}>{t("restore")}</Button>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
