"use client";

/**
 * Commerce → Online store → Edit theme: the store builder, on the whole screen (the dashboard shell hides its sidebar and
 * header here). Sections, theme and modules are in the top bar, pages in its page menu and history in "..."; the open one is on the left, the live shop in
 * the middle and the settings of the one thing that is selected: under the list in the left panel up to 1680 pixels (in its place when the
 * window is low), beside the shop on wider screens. The panels can be hidden to give the shop the whole window. On phones the panel and the preview swap. The draft saves by itself (builder-context.tsx). "Save draft" never changes the live shop; "Publish" does, and keeps a version to go back
 * to. Admins edit; agents look (the API and RLS enforce the same rule). Every value is validated again on the server
 * (shop-sections.ts).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  Blocks, CalendarClock, Download, Ellipsis, ExternalLink, Eye, Files, History, Keyboard, Layers, LayoutGrid, Loader2, LogOut, Maximize2, Minimize2, Monitor, MousePointerClick, Palette, Pencil, Redo2, Search, Share2, Smartphone, Tablet, Trash2, Undo2, Upload, ZoomOut, type LucideIcon,
} from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { useMatchMedia } from "@/hooks/use-match-media";
import { cn } from "@/lib/utils";
import { FeatureLocked } from "@/components/billing/feature-locked";
import { MediaPicker } from "@/components/inbox/media-library/media-picker";
import { Button, buttonVariants } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { InlineError } from "@/components/ui/inline-error";
import { OptionSelect } from "@/components/ui/option-select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { groupsOver, SECTION_SPECS } from "@/lib/commerce/shop-sections";
import { currentTheme } from "@/lib/commerce/shop-theme-library";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import { BuilderProvider, useBuilder, type Device, type PreviewPage, type Workspace } from "./builder-context";
import { Canvas } from "./builder-canvas";
import { AiProposal } from "./builder-ai-change";
import { checkDraft, type Finding, type Waits } from "./builder-check";
import { CheckPanel } from "./builder-check-panel";
import { Inspector } from "./builder-inspector";
import { SaveNotice } from "./builder-notice";
import { clearUnfinished, unfinishedKey, unfinishedOf, useUnfinished } from "./builder-unfinished";
import { HistoryPanel, ModulesPanel, PagesPanel, SectionsPanel, type OpenSections } from "./builder-panels";
import { SectionPicker } from "./builder-picker";
import { DraftsPanel, SharePanel } from "./builder-drafts";
import { PlansPanel } from "./builder-plans";
import { Splitter, useKeptSize } from "./builder-splitter";
import { ThemePanel } from "./builder-theme";
import { StoreWriterDialog } from "./builder-writer";
import { STEADY_MS } from "./builder-blocks";
import { focusLine } from "./builder-block-menu";
import { duplicateItem, pasteAt, removeItem } from "./builder-groups";
import { ThemeGallery } from "./theme-gallery";
import { PageBoard } from "./builder-board";
import type { BrowseTarget } from "./builder-browse";
import { readSectionClip } from "./builder-clipboard";
import { useDesignFile } from "./builder-design-items";
import { ExamplePicker } from "./builder-example";
import { FindDialog } from "./builder-find";
import { isMac, keyText } from "./builder-keys";
import { usePageList } from "./builder-page-list";
import { newId, type Chosen } from "./builder-pages";
import { ShortcutsDialog } from "./builder-shortcuts";

const WORKSPACES: { id: Workspace; icon: LucideIcon }[] = [{ id: "sections", icon: Layers }, { id: "theme", icon: Palette }, { id: "modules", icon: Blocks }];
/** The page menu's way to the list of pages and menus. */
const MANAGE_PAGES = "__pages";
const STORE = "/commerce/store";
/** An open dialog, menu or list takes the keys; the shop's own ones inside the preview do not count. */
const overlayOpen = () => [...document.querySelectorAll("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]")].some((el) => !el.closest("[data-canvas]"));

export function ThemeEditor() {
  const t = useTranslations("Commerce.storeEditor");
  const ts = useTranslations("Commerce.storeSite");
  const [view, setView] = useState<ThemeEditorView | null>(null);
  const [problem, setProblem] = useState<null | "error" | "locked">(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let off = false;
    authFetch("/api/commerce/store-site/theme", { cache: "no-store" })
      .then(async (res) => {
        if (off) return;
        if (res.status === 402) return setProblem("locked");
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as ThemeEditorView;
        if (!off) setView(data);
      })
      .catch(() => { if (!off) setProblem("error"); });
    return () => { off = true; };
  }, [attempt]);

  const back = <Link href={STORE} className={buttonVariants({ variant: "outline" })}>{t("back")}</Link>;
  return (
    <div className="flex h-full min-h-0 flex-col" data-support-area="commerce.store.editor">
      {view?.ready ? <BuilderProvider initial={view}><Builder /></BuilderProvider> : (
        <div className="grid flex-1 place-items-center p-6">
          {problem === "locked" ? <div className="w-full max-w-xl space-y-4"><FeatureLocked feature="storefront" />{back}</div>
            : problem === "error" ? <div className="space-y-2 text-center"><InlineError message={t("loadError")} onRetry={() => { setProblem(null); setAttempt((n) => n + 1); }} />{back}</div>
            : view ? <div className="max-w-sm space-y-4 text-center"><p className="text-sm">{t("notReady")}</p>{back}</div>
            : <Loader2 className="size-5 animate-spin text-muted-foreground" aria-label={ts("loading")} />}
        </div>
      )}
    </div>
  );
}

/** The panels' width, and the list's share of the left one in percent: the usual, the least and the most. */
const PANEL: [number, number, number] = [304, 280, 440];
const ASIDE: [number, number, number] = [320, 300, 460];
const LIST_SHARE: [number, number, number] = [36, 20, 70];
/** The page as large as fits, or smaller to see more of it at once. */
const ZOOMS = [1, 0.75, 0.5, 0.33];

const waits: Waits = (section, field) => unfinishedOf(unfinishedKey(section, field), (field === "css" ? section.style?.css : section.settings.backVideo as string | null) ?? null) !== null;

function Builder() {
  const t = useTranslations("Commerce.storeEditor");
  const ts = useTranslations("Commerce.storeSite");
  const themes = useTranslations("Commerce.storeThemes");
  const b = useBuilder();
  const { workspace, setWorkspace, device, setDevice, selection, select, undo, redo, save, dirty, busy, trouble, canEdit, doc, sections, setSection, copied, copySection, copiedPart, copyPart, duplicateSection, pasteSection, removeSection } = b;
  // The settings have a side of their own only where the shop keeps its computer width next to both panels. They stay there, so a click never resizes the shop.
  const wide = useMatchMedia("(min-width: 1680px)");
  const phone = !useMatchMedia("(min-width: 1024px)");
  // Room for the list and the settings under each other, so the owner never loses their place in the list.
  const tall = useMatchMedia("(min-height: 640px)");
  const [panelWidth, setPanelWidth] = useKeptSize("bodhinox-builder-panel", ...PANEL);
  const [asideWidth, setAsideWidth] = useKeptSize("bodhinox-builder-settings", ...ASIDE);
  const [listShare, setListShare] = useKeptSize("bodhinox-builder-list", ...LIST_SHARE);
  const shown = device ?? (phone ? "phone" : "desktop");
  const [adding, setAdding] = useState<{ at: number; above?: boolean } | null>(null);
  const [open, setOpen] = useState<OpenSections>({});
  /** "Publish" found something worth a look: its list is in the panel. */
  const [checking, setChecking] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [writing, setWriting] = useState(false);
  /** The shop alone in the window; its words, pictures and order can still be changed on the page. */
  const [alone, setAlone] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [steady, setSteady] = useState(false);
  const steadyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(steadyTimer.current), []);
  const list = useRef<HTMLDivElement>(null);
  const full = alone && !phone;
  /** Links on the page open their page of the builder. */
  const [walking, setWalking] = useState(false);
  /** Every page as a small picture, in the canvas's place. */
  const [board, setBoard] = useState(false);
  const [finding, setFinding] = useState(false);
  const [keys, setKeys] = useState(false);
  const [themeGroup, setThemeGroup] = useState<string>();
  /** What the product page and the lists are shown with, for this visit. */
  const [example, setExample] = useState<Chosen>({ product: null, list: null });
  // Something picked in a list is shown on the page, so what stands in its place goes.
  if (selection && board) setBoard(false);
  if (selection && walking) setWalking(false);

  const add = useCallback((at: number, above?: boolean) => { setWorkspace("sections"); setAdding({ at, above }); setChecking(false); setPreviewing(false); setAlone(false); setBoard(false); setWalking(false); }, [setWorkspace]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const key = e.key.toLowerCase();
      const typing = e.target instanceof HTMLElement && !!e.target.closest("input, textarea, select, [contenteditable]");
      if ((e.ctrlKey || e.metaKey) && key === "s") { e.preventDefault(); if (canEdit && dirty && !busy && trouble?.kind !== "conflict" && trouble?.kind !== "other") void save(); return; }
      if ((e.ctrlKey || e.metaKey) && key === "\\") { e.preventDefault(); setAlone((on) => !on); return; }
      if ((e.ctrlKey || e.metaKey) && key === "k") { e.preventDefault(); if (finding || !overlayOpen()) setFinding(!finding); return; }
      // In a field the browser's own undo works on the words being typed.
      if (typing) return;
      if ((e.ctrlKey || e.metaKey) && (key === "y" || (key === "z" && e.shiftKey))) { e.preventDefault(); redo(); return; }
      if ((e.ctrlKey || e.metaKey) && key === "z") { e.preventDefault(); undo(); return; }
      if (overlayOpen()) return;
      if (e.key === "?") { e.preventDefault(); setKeys(true); return; }
      if (key === "escape" && (walking || board)) { setWalking(false); setBoard(false); return; }
      const at = selection?.kind === "section" ? sections.findIndex((s) => s.id === selection.id) : -1;
      const item = selection?.kind === "section" ? selection.item : undefined, col = selection?.kind === "section" ? selection.col : undefined;
      // Escape steps out: from a block to the group around it, then to its section, then to nothing.
      if (key === "escape") {
        select(at >= 0 && item !== undefined ? { kind: "section", id: sections[at].id, item: groupsOver(sections[at].items, item)[0] } : selection?.kind === "module" && selection.item !== undefined ? { kind: "module", id: selection.id } : null);
        return;
      }
      if (!canEdit) return;
      const plain = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey;
      const put = (id: string, next: { items: typeof sections[number]["items"]; at: number | null } | null) => {
        if (!next || !setSection(id, { items: next.items })) return;
        select({ kind: "section", id, item: next.at ?? undefined });
        // In the outline, the focus goes with the block.
        if (document.activeElement?.closest("[data-line]")) focusLine(id, next.at);
      };
      if (plain && key === "d" && at >= 0) {
        e.preventDefault();
        const section = sections[at];
        if (item === undefined || !section.items[item]) duplicateSection(section.id);
        else put(section.id, duplicateItem(section, item));
      }
      else if (plain && key === "c" && at >= 0 && getSelection()?.isCollapsed !== false) {
        e.preventDefault();
        const { id, type, items } = sections[at];
        if (type === "blocks" && item !== undefined && items[item]) copyPart(id, item); else copySection(id);
      }
      else if (plain && key === "v" && copiedPart) {
        e.preventDefault();
        const section = at >= 0 && sections[at].type === "blocks" ? sections[at] : null;
        const next = section && pasteAt(section, copiedPart, item, col);
        if (section && next) put(section.id, next);
        else toast.error(section ? t("blockMenu.noPaste", { max: SECTION_SPECS.blocks.items!.max }) : t("blockMenu.pasteWhere"));
      }
      // A section is pasted by the paste event below, which can read what another tab copied.
      else if ((key === "delete" || (key === "backspace" && isMac())) && at >= 0) {
        e.preventDefault();
        const section = sections[at];
        if (item === undefined || !section.items[item]) removeSection(section.id);
        else put(section.id, removeItem(section, item));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [board, busy, canEdit, copiedPart, copyPart, copySection, dirty, duplicateSection, finding, redo, removeSection, save, sections, select, selection, setSection, t, trouble, undo, walking]);

  const { insertSection } = b, account = b.view.accountId;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !canEdit || walking || board || overlayOpen()) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]")) return;
      const pasted = readSectionClip(account, e.clipboardData?.getData("text/plain") ?? "");
      if (!pasted && !copied) return;
      e.preventDefault();
      const at = selection?.kind === "section" ? sections.findIndex((s) => s.id === selection.id) : -1;
      const to = at >= 0 ? at + 1 : sections.length, above = at >= 0 ? !!sections[at].above : undefined;
      if (pasted) insertSection({ ...pasted, id: newId() }, to, above);
      else pasteSection(to, above);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [account, board, canEdit, copied, insertSection, pasteSection, sections, selection, walking]);

  /** Puts away what stands over the page or its lists. */
  const clear = () => { setAdding(null); setChecking(false); setBrowsing(false); setBoard(false); setWalking(false); setPreviewing(false); setAlone(false); setThemeGroup(undefined); };
  const openWorkspace = (id: Workspace) => { setWorkspace(id); clear(); select(null); };
  const walk = (on: boolean) => { if (on) { clear(); select(null); setPreviewing(true); } setWalking(on); };
  const showBoard = (on: boolean) => { if (on) { clear(); select(null); setPreviewing(true); } setBoard(on); };
  // The one that is open already puts the panels away, and brings them back.
  const pickWorkspace = (id: Workspace) => (!phone && !full && id === workspace && !selection && adding === null && !checking ? setAlone(true) : openWorkspace(id));
  const nav = <Nav open={full ? null : workspace} onPick={pickWorkspace} />;

  const { theme, view, publish, setTab, setPage } = b, { preview } = view;
  const follow = ({ page: to, product, list: of }: BrowseTarget) => {
    if (product) setExample((now) => ({ ...now, product }));
    if (of) setExample((now) => ({ ...now, list: of }));
    if (to) setPage(to);
  };
  const openFromBoard = (to: PreviewPage) => { setBoard(false); setPreviewing(phone); setWorkspace("sections"); setPage(to); select(null); };
  const typing = useUnfinished();
  // `typing` changes with every text that cannot be used yet.
  const found = useMemo(() => (checking && typing >= 0 ? checkDraft(doc, theme, preview, waits) : []), [checking, doc, theme, preview, typing]);
  // What waits in a field belongs to this shop and this visit.
  useEffect(() => clearUnfinished, []);
  const publishNow = () => { setChecking(false); void publish(); };
  // Only what is found makes a step of it. While the list is there only its own button publishes, so a double press never skips it.
  const askPublish = () => {
    if (checking) return;
    if (!checkDraft(doc, theme, preview, waits).length) { publishNow(); return; }
    select(null); setChecking(true); setAdding(null); setBrowsing(false); setPreviewing(false); setAlone(false);
  };
  const openFinding = ({ workspace: at, page, selection: part, tab }: Finding) => {
    setWorkspace(at);
    if (page) setPage(page);
    if (tab && part?.kind === "section") setTab(part.item === undefined ? "section" : "block", tab);
    // The whole shop's colors have no settings of one part: their panel takes the place of the list.
    if (!part) setChecking(false);
    select(part);
  };

  const preset = currentTheme(doc);
  const themeName = preset ? themes(`themes.${preset.id}.name` as never) : ts(`templates.${doc.template}.name`);
  const settingsInPanel = !wide && !!selection && adding === null;
  const below = !phone && tall;
  const stacked = settingsInPanel && below && !steady;
  // The list is lower now: what was picked stays in view.
  useEffect(() => { if (stacked) list.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" }); }, [stacked]);
  // The list keeps its height for as long as a second click of a double click can come: it would land on the settings.
  const holdList = () => {
    if (stacked || !below) return;
    setSteady(true);
    window.clearTimeout(steadyTimer.current);
    steadyTimer.current = window.setTimeout(() => setSteady(false), STEADY_MS);
  };
  // On a phone or in a low window the settings take the list's place; a module switched on or a row tapped opens them there.
  const panel = settingsInPanel && !below ? <Inspector onBack={() => select(null)} />
    : checking ? <CheckPanel found={found} onOpen={openFinding} onPublish={publishNow} onClose={() => setChecking(false)} />
    : adding !== null ? <SectionPicker {...adding} onClose={() => setAdding(null)} />
    : workspace === "sections" ? <SectionsPanel onAdd={add} onWrite={() => setWriting(true)} open={open} onOpen={setOpen} />
    : workspace === "theme" ? <ThemePanel themeName={themeName} group={themeGroup} onBrowse={() => { setBoard(false); setBrowsing(true); setPreviewing(true); }} />
    : workspace === "modules" ? <ModulesPanel />
    : workspace === "pages" ? <PagesPanel /> : workspace === "drafts" ? <DraftsPanel /> : workspace === "share" ? <SharePanel /> : workspace === "plans" ? <PlansPanel /> : <HistoryPanel />;

  return (
    <>
      <TopBar device={shown} onDevice={setDevice} phone={phone} previewing={previewing} onPreview={setPreviewing} full={full} onFull={setAlone} zoom={zoom} onZoom={setZoom}
        nav={phone ? null : nav} onOpen={openWorkspace} onPublish={askPublish} walking={walking} onWalk={walk} board={board} onBoard={showBoard}
        onFind={() => setFinding(true)} onShortcuts={() => setKeys(true)} example={example} onExample={setExample} />
      <SaveNotice />
      <AiProposal />
      <div className="flex min-h-0 flex-1 flex-col-reverse lg:flex-row">
        {phone && nav}
        <div style={phone ? undefined : { width: panelWidth }} className={cn("min-h-0 w-full flex-1 flex-col bg-card lg:flex-none", full ? "lg:hidden" : "lg:flex", previewing ? "hidden" : "flex")}>
          <div ref={list} onPointerDownCapture={holdList} className="flex min-h-0 flex-col" style={{ height: stacked ? `${listShare}%` : "100%" }}>{panel}</div>
          {stacked && (
            <>
              <Splitter label={t("resizeList")} size={listShare} usual={LIST_SHARE[0]} min={LIST_SHARE[1]} max={LIST_SHARE[2]} per={(line) => 100 / (line.parentElement?.clientHeight || 1)} onSize={setListShare} />
              <div className="flex min-h-0 flex-1 flex-col"><Inspector outlined={workspace === "sections" && !checking} /></div>
            </>
          )}
        </div>
        {!phone && !full && <Splitter label={t("resizePanel")} upright size={panelWidth} usual={PANEL[0]} min={PANEL[1]} max={PANEL[2]} onSize={setPanelWidth} />}
        <div className={cn("min-h-0 min-w-0 flex-1 flex-col bg-muted/60 p-3 lg:flex lg:p-2", previewing ? "flex" : "hidden")}>
          {board ? <PageBoard onOpen={openFromBoard} onClose={() => setBoard(false)} />
            : browsing
            ? <div className="min-h-0 flex-1 overflow-y-auto rounded-2xl border border-border bg-card p-4 sm:p-6"><Gallery onClose={() => setBrowsing(false)} /></div>
            : <Canvas device={shown} zoom={phone ? 1 : zoom} onAdd={add} onPick={() => setAdding(null)} onSettings={full ? () => setAlone(false) : undefined} example={example}
                browse={walking ? { onLink: follow, onExit: () => setWalking(false) } : undefined} />}
          {/* On a phone the settings of what was tapped slide up under the page, which stays in view while they change. */}
          {phone && previewing && !browsing && !board && selection && (
            <div className="-mx-3 -mb-3 mt-3 flex h-[52%] shrink-0 flex-col overflow-hidden rounded-t-2xl border-t border-border bg-card shadow-[0_-8px_24px_rgba(0,0,0,0.12)] motion-safe:animate-in motion-safe:slide-in-from-bottom">
              <Inspector onBack={() => select(null)} />
            </div>
          )}
        </div>
        {wide && !full && (
          <>
            <Splitter label={t("resizePanel")} upright side="after" size={asideWidth} usual={ASIDE[0]} min={ASIDE[1]} max={ASIDE[2]} onSize={setAsideWidth} />
            <aside style={{ width: asideWidth }} className="flex shrink-0 flex-col bg-card"><Inspector outlined={workspace === "sections" && adding === null && !checking} /></aside>
          </>
        )}
      </div>
      <Pictures />
      <StoreWriterDialog open={writing} onOpenChange={setWriting} />
      <ShortcutsDialog open={keys} onOpenChange={setKeys} />
      <FindDialog open={finding} onOpenChange={setFinding} onGo={clear} onBrowse={() => walk(true)} onBoard={() => showBoard(true)} onShortcuts={() => setKeys(true)}
        onThemeGroup={(group) => { setWorkspace("theme"); select(null); setThemeGroup(group); }}
        onCheck={canEdit ? () => { clear(); select(null); setChecking(true); } : undefined} />
    </>
  );
}

/** What can be edited: in the top bar, or along the bottom of a phone. */
function Nav({ open, onPick }: { open: Workspace | null; onPick: (id: Workspace) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  return (
    <nav aria-label={t("workspaces")} className="flex shrink-0 justify-around border-t border-border bg-card px-1 py-1 lg:justify-start lg:gap-0.5 lg:border-t-0 lg:p-0">
      {WORKSPACES.map(({ id, icon: Icon }) => {
        const on = open === id;
        return (
          <button key={id} type="button" aria-current={on ? "page" : undefined} title={t(`rail.${id}`)} onClick={() => onPick(id)}
            className={cn("flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl px-0.5 py-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring lg:h-9 lg:min-h-0 lg:flex-none lg:flex-row lg:gap-2 lg:rounded-lg lg:px-2.5 lg:text-[13px] pointer-coarse:lg:h-11",
              on ? "bg-primary-soft text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
            <Icon className="size-5 lg:size-4" aria-hidden />
            <span className="max-w-full truncate lg:max-xl:sr-only">{t(`rail.${id}`)}</span>
          </button>
        );
      })}
    </nav>
  );
}

function TopBar({ device, onDevice, phone, previewing, onPreview, full, onFull, zoom, onZoom, nav, onOpen, onPublish, walking, onWalk, board, onBoard, onFind, onShortcuts, example, onExample }: {
  walking: boolean; onWalk: (on: boolean) => void; board: boolean; onBoard: (on: boolean) => void; onFind: () => void; onShortcuts: () => void; example: Chosen; onExample: (example: Chosen) => void;
  device: Device; onDevice: (d: Device) => void; phone: boolean; previewing: boolean; onPreview: (on: boolean) => void; nav: React.ReactNode; onOpen: (id: Workspace) => void; onPublish: () => void;
  /** The panels are hidden. */ full: boolean; onFull: (on: boolean) => void; zoom: number; onZoom: (zoom: number) => void;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const pages = usePageList();
  const design = useDesignFile();
  const td = useTranslations("Commerce.storeDrafts");
  const router = useRouter();
  const confirm = useConfirm();
  const { view, dirty, busy, saving, trouble, leaveUnsaved, canEdit, undo, redo, canUndo, canRedo, save, discard, page, setPage, selection, select } = useBuilder();
  const status = saving || busy === "save" ? t("statusSaving")
    : dirty ? (trouble?.kind === "refused" ? `${t("statusUnsaved")}. ${trouble.text}` : trouble?.kind === "retry" ? t("statusRetry") : t("statusUnsaved"))
    : view.hasDraft ? t("statusDraft") : t("statusLive");
  const conflict = trouble?.kind === "conflict" || trouble?.kind === "other";

  const leave = async () => {
    if (dirty && !(await confirm({ title: t("leaveTitle"), body: t("leaveBody"), confirmLabel: t("leave"), destructive: true }))) return;
    leaveUnsaved();
    router.push(STORE);
  };
  const throwAway = async () => {
    if (await confirm({ title: t("discardTitle"), body: t("discardBody"), confirmLabel: t("discard"), destructive: true })) await discard();
  };
  const sizes: { value: Device; label: string; icon: LucideIcon }[] = [
    { value: "desktop", label: t("desktop"), icon: Monitor }, { value: "tablet", label: t("tablet"), icon: Tablet }, { value: "phone", label: t("phone"), icon: Smartphone },
  ];
  const history = (
    <>
      <Button type="button" size="icon" variant="ghost" disabled={!canUndo} aria-label={t("undo")} title={t("undo")} onClick={undo}><Undo2 /></Button>
      <Button type="button" size="icon" variant="ghost" disabled={!canRedo} aria-label={t("redo")} title={t("redo")} onClick={redo}><Redo2 /></Button>
    </>
  );

  return (
    <header className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 border-b border-border bg-card px-3 py-2">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Button type="button" size="icon" variant="ghost" aria-label={t("exit")} title={t("exit")} onClick={leave}><LogOut className="rotate-180" /></Button>
        {nav}
        <div className="min-w-0 max-[359px]:sr-only lg:flex lg:items-center lg:gap-2.5">
          <h1 className="truncate text-sm font-semibold leading-tight lg:max-[1499px]:sr-only">{view.preview.name}</h1>
          <p role="status" title={status} className="flex items-center gap-1.5 truncate text-xs text-muted-foreground lg:min-w-0 lg:rounded-full lg:bg-muted lg:px-2.5 lg:py-1">
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dirty || view.hasDraft ? "bg-amber-500" : "bg-emerald-500")} /><span className="truncate">{status}</span>
          </p>
        </div>
      </div>

      <div className="order-last flex w-full flex-wrap items-center gap-2 lg:order-none lg:w-auto">
        <OptionSelect fit className="lg:max-w-56" aria-label={t("previewOf")} value={page} onValueChange={(v) => {
            if (v === MANAGE_PAGES) { onOpen("pages"); return; }
            setPage(v as PreviewPage);
            // Its settings would act on a section that is no longer in view.
            if (selection?.kind === "section" || selection?.kind === "main" || selection?.kind === "design") select(null);
          }}
          options={[...pages, { value: MANAGE_PAGES, label: t("managePages"), group: t("tabs.pages") }]} />
        <ExamplePicker chosen={example} onChange={onExample} />
        <Button type="button" size="icon" variant="ghost" aria-pressed={board} aria-label={t("board.title")} title={t("board.title")} className={cn(board && "bg-primary-soft text-primary")} onClick={() => onBoard(!board)}><LayoutGrid /></Button>
        <Button type="button" size="icon" variant="ghost" aria-pressed={walking} aria-label={t("browse.switch")} title={t("browse.switch")} className={cn(walking && "bg-primary-soft text-primary", phone && !previewing && "max-[359px]:hidden")} onClick={() => onWalk(!walking)}><MousePointerClick /></Button>
        {phone && canEdit && <div className={cn("flex items-center sm:hidden", previewing && "max-[359px]:hidden")}>{history}</div>}
        {phone && (
          <Button type="button" variant="outline" className="ml-auto max-[359px]:px-2.5" onClick={() => onPreview(!previewing)}>{previewing ? <Pencil /> : <Eye />}<span className="max-[359px]:sr-only">{previewing ? t("edit") : t("preview")}</span></Button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 lg:flex-1 lg:justify-end">
        {!phone && (
          <>
            <Button type="button" size="icon" variant="ghost" aria-label={t("find.open")} title={`${t("find.open")} (${keyText("Mod K")})`} onClick={onFind}><Search /></Button>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button type="button" size="icon" variant="ghost" aria-label={t("zoom")} title={t("zoom")} className={cn(zoom !== 1 && "bg-primary-soft text-primary")} />}><ZoomOut /></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuRadioGroup value={zoom} onValueChange={(z) => onZoom(z as number)}>
                  {ZOOMS.map((z) => <DropdownMenuRadioItem key={z} value={z} closeOnClick>{z === 1 ? t("zoomFit") : `${Math.round(z * 100)}%`}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button type="button" size="icon" variant="ghost" aria-pressed={full} aria-label={t("hidePanels")} title={`${t(full ? "showPanels" : "hidePanels")} (${keyText("Mod \\")})`} onClick={() => onFull(!full)}>{full ? <Minimize2 /> : <Maximize2 />}</Button>
          </>
        )}
        {(!phone || previewing) && (
          <SegmentedControl size="sm" className="max-md:hidden" aria-label={t("device")} value={device} onValueChange={onDevice}
            options={sizes.map(({ value, label, icon: Icon }) => ({ value, label: <><Icon className="size-4" aria-hidden /><span className="sr-only">{label}</span></> }))} />
        )}
        {canEdit && (
          <div className="hidden items-center sm:flex">{history}</div>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button type="button" size="icon" variant="ghost" aria-label={t("more")} />}><Ellipsis /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem render={<a href={`/s/${view.preview.handle}`} target="_blank" rel="noopener noreferrer" />}><ExternalLink />{t("viewStore")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onOpen("share")}><Share2 />{td("share")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onOpen("drafts")}><Files />{td("drafts")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onOpen("plans")}><CalendarClock />{td("plans")}</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onOpen("history")}><History />{t("tabs.history")}</DropdownMenuItem>
            {phone && <DropdownMenuItem onClick={onFind}><Search />{t("find.open")}</DropdownMenuItem>}
            <DropdownMenuItem onClick={onShortcuts}><Keyboard />{t("shortcuts.title")}</DropdownMenuItem>
            {canEdit && <DropdownMenuItem onClick={design.save}><Download />{t("designFile.export")}</DropdownMenuItem>}
            {canEdit && <DropdownMenuItem onClick={design.open}><Upload />{t("designFile.import")}</DropdownMenuItem>}
            {canEdit && view.hasDraft && !dirty && <DropdownMenuItem variant="destructive" disabled={!!busy} onClick={throwAway}><Trash2 />{t("discard")}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
        {canEdit && (
          <>
            <Button type="button" variant="outline" disabled={!!busy || !dirty || conflict} onClick={save}>
              {busy === "save" && <Loader2 className="animate-spin" />}<span className="sm:hidden">{t("saveShort")}</span><span className="max-sm:hidden">{t("saveDraft")}</span>
            </Button>
            <Button type="button" disabled={!!busy || conflict || (!dirty && !view.hasDraft)} onClick={onPublish}>{busy === "publish" && <Loader2 className="animate-spin" />}{t("publish")}</Button>
          </>
        )}
      </div>
    </header>
  );
}

function Gallery({ onClose }: { onClose: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { view, doc, canEdit, update } = useBuilder();
  return (
    <>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t("changeTheme")}</h2>
          <p className="text-[13px] text-muted-foreground">{t("switchKeeps")}</p>
        </div>
        <Button type="button" variant="outline" onClick={onClose}>{t("closeGallery")}</Button>
      </div>
      <ThemeGallery view={view} doc={doc} canEdit={canEdit} compact onUse={(next) => { update(next); onClose(); }} />
    </>
  );
}

function Pictures() {
  const ts = useTranslations("Commerce.storeSite");
  const { picking, closePicker, addMedia } = useBuilder();
  return (
    <MediaPicker open={picking !== null} onOpenChange={(open) => { if (!open) closePicker(); }} initialKind="image" onPick={(media) => {
      if (media.kind !== "image" || !picking) return void toast.error(ts("imageOnly"));
      addMedia(media.id, media.url);
      picking(`media:${media.id}`);
    }} />
  );
}
