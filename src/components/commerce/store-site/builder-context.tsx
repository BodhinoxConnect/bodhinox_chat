"use client";

/**
 * The store builder's state: the draft with undo and redo, what is selected,
 * which workspace is open, and the save, publish, discard and restore calls.
 * "Save draft" never changes the live shop; "Publish" does. Every call carries
 * the draft version, so two people never overwrite each other silently.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth/client";
import { useCan } from "@/hooks/use-can";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import type { PublicProduct } from "@/lib/commerce/public-shop";
import { allSections, DESIGNED_PAGES, moduleOf, parseSection, SHOP_CONTENT_LIMITS, type FieldValues, type SectionStyle, type ShopDocument, type ShopModuleId, type ShopPageSlug, type ShopSection } from "@/lib/commerce/shop-sections";
import { resolveTheme, ShopThemeError, SOCIAL_NAMES, type ResolvedShopTheme, type ShopSocial, type ShopThemeSettings } from "@/lib/commerce/shop-templates";
import { pasteStyle } from "./builder-blocks";
import {
  designOf, hasMainSettings, mainPageOf, newId, ownPageOf, pageOfSection, placePart, putSection, sectionLimit, sectionPageOf, sectionsOf, stepPart, withOwnAnchor, withSections, type PreviewPage, type SectionPage,
} from "./builder-pages";

export type Workspace = "sections" | "theme" | "modules" | "pages" | "history";
export type Device = "desktop" | "tablet" | "phone";
export type { PreviewPage, SectionPage };
export type Selection =
  /** `col`: an empty column of a blank section, to add a block to. */
  | { kind: "section"; id: string; item?: number; col?: number }
  | { kind: "header" } | { kind: "footer" }
  | { kind: "module"; id: ShopModuleId; item?: number }
  | { kind: "page"; slug: ShopPageSlug }
  | { kind: "own"; id: string }
  /** A page design, and the main part of the product page or a list. */
  | { kind: "design"; id: string }
  | { kind: "main" }
  | { kind: "listing" }
  | null;
/** The two sides of the settings of a section or block: what it says, and how it looks. */
export type SettingsTab = "content" | "design";
export type Busy = null | "save" | "publish" | "discard" | "restore";

/** Steps kept for undo. */
const HISTORY = 60;
/** The section a refused value is in, by its path. */
const SECTION_PATH = new RegExp(`^(?:pageSections\\.(${DESIGNED_PAGES.join("|")})\\.|(?:customPages|designs)\\.\\d+\\.sections\\.|sections\\.)(\\d+)\\.`);
/** Typing in one field within this time is one undo step. */
const SAME_STEP_MS = 900;

interface Steps { past: ShopDocument[]; future: ShopDocument[]; key: string | null; at: number }
const NO_STEPS: Steps = { past: [], future: [], key: null, at: 0 };

/** A menu row still being typed (no label yet) is left out of what is saved. */
const named = (links: ShopDocument["menu"]): ShopDocument["menu"] =>
  links.filter((l) => l.label.trim()).map((l) => (l.under ? { ...l, under: l.under.filter((u) => u.label.trim()) } : l));

/** What a section is called in the builder: the owner's name for it, else its type. */
export function useSectionName() {
  const t = useTranslations("Commerce.storeEditor");
  return (section: ShopSection): string => section.name ?? t(`sections.${section.type}`);
}

/** The same selection after the draft went from `before` to `after`: nothing when its part is gone, the whole part when its block may be another one now. */
function stillSelected(now: Selection, before: ShopDocument, after: ShopDocument): Selection {
  if (now?.kind === "own") return ownPageOf(after, `own:${now.id}`) ? now : null;
  if (now?.kind === "design") return designOf(after, `design:${now.id}`) ? now : null;
  if (now?.kind !== "section" && now?.kind !== "module") return now;
  const itemsIn = (doc: ShopDocument) => (now.kind === "module" ? moduleOf(doc.modules, now.id).items : allSections(doc).find((s) => s.id === now.id)?.items);
  const [was, is] = [itemsIn(before), itemsIn(after)];
  if (!is) return null;
  const same = now.item === undefined || (was?.length === is.length && is.every((block, i) => i === now.item || JSON.stringify(block) === JSON.stringify(was[i])));
  return same ? now : { ...now, item: undefined };
}

export interface Builder {
  view: ThemeEditorView;
  doc: ShopDocument;
  theme: ResolvedShopTheme;
  canEdit: boolean;
  dirty: boolean;
  busy: Busy;
  /** Change the draft. Calls with the same `key` in quick succession are one undo step. */
  update: (patch: Partial<ShopDocument>, key?: string) => void;
  setTheme: (patch: Partial<ShopThemeSettings>, key?: string) => void;
  setSection: (id: string, patch: Partial<ShopSection> | ((now: ShopSection) => Partial<ShopSection>), key?: string) => void;
  /** `above`: over the page's main part, where "at" alone does not tell. */
  insertSection: (section: ShopSection, at: number, above?: boolean) => void;
  /** A section, or the page's main part (MAIN), before another one or at the end. */
  placeSection: (id: string, before: string | null) => void;
  stepSection: (id: string, by: 1 | -1) => void;
  duplicateSection: (id: string) => void;
  removeSection: (id: string) => void;
  /** The section that was copied, to paste on any page. */
  copied: ShopSection | null;
  copySection: (id: string) => void;
  pasteSection: (at: number, above?: boolean) => void;
  /** The look of a section that was copied, to give to another one. */
  copiedLook: SectionStyle | null;
  copyLook: (style: SectionStyle | undefined) => void;
  pasteLook: (id: string) => void;
  /** The block whose look was copied. */
  copiedBlock: FieldValues | null;
  copyBlockLook: (item: FieldValues) => void;
  /** Keep a copy of a section to use again. */
  keepSection: (id: string, name: string) => void;
  /** Adds a section to the saved ones. False, with the reason in a message, when it cannot be kept. */
  addSaved: (name: string, section: ShopSection) => boolean;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  save: () => Promise<ThemeEditorView | null>;
  publish: () => Promise<void>;
  discard: () => Promise<unknown>;
  restore: (number: number) => Promise<unknown>;
  selection: Selection;
  select: (selection: Selection) => void;
  /** The side that is open, kept from one section or block to the next. */
  tabs: Record<"section" | "block", SettingsTab>;
  setTab: (of: "section" | "block", tab: SettingsTab) => void;
  workspace: Workspace;
  setWorkspace: (workspace: Workspace) => void;
  /** The page whose sections the outline lists: the page on the canvas, or Home while a text page is shown. */
  sectionPage: SectionPage;
  /** The sections of that page. */
  sections: ShopSection[];
  page: PreviewPage;
  setPage: (page: PreviewPage) => void;
  /** An image ref (https URL or media:<id>) to a URL the preview can load. */
  image: (ref: string | null) => string | null;
  /** Opens the media library; the picked picture's ref goes to `target`. */
  pickImage: (target: (ref: string) => void) => void;
  picking: ((ref: string) => void) | null;
  closePicker: () => void;
  addMedia: (id: string, url: string) => void;
  /** Products found by the picker, for the preview. */
  addProducts: (products: PublicProduct[]) => void;
}

const Context = createContext<Builder | null>(null);

export function useBuilder(): Builder {
  const value = useContext(Context);
  if (!value) throw new Error("useBuilder needs BuilderProvider");
  return value;
}

export function BuilderProvider({ initial, children }: { initial: ThemeEditorView; children: ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  const te = useTranslations("Commerce.settings.errors");
  const canEdit = useCan("edit-settings");
  const [view, setView] = useState(initial);
  const [doc, setDoc] = useState<ShopDocument>(initial.draft);
  const [steps, drawSteps] = useState<Steps>(NO_STEPS);
  // The steps of now, for an undo that is offered in a message and pressed later.
  const history = useRef(steps);
  const setSteps = useCallback((next: Steps) => { history.current = next; drawSteps(next); }, []);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [selection, select] = useState<Selection>(null);
  // The Online store page links straight to the saved versions.
  const startOn = useSearchParams().get("workspace") === "history" ? "history" : "sections";
  const [workspace, setWorkspace] = useState<Workspace>(startOn);
  const [page, setPage] = useState<PreviewPage>("home");
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>(initial.mediaUrls);
  // With the pictures chosen since the last save, for the small pictures of the shop.
  const shownView = useMemo(() => ({ ...view, mediaUrls }), [view, mediaUrls]);
  const [copied, setCopied] = useState<ShopSection | null>(null);
  const [copiedLook, setCopiedLook] = useState<SectionStyle | null>(null);
  const [copiedBlock, setCopiedBlock] = useState<FieldValues | null>(null);
  const [tabs, setTabs] = useState<Builder["tabs"]>({ section: "content", block: "content" });
  const setTab = useCallback<Builder["setTab"]>((of, tab) => setTabs((now) => ({ ...now, [of]: tab })), []);
  const [picking, setPicking] = useState<((ref: string) => void) | null>(null);
  // The newest draft, for callbacks that run after a state change (a picked picture, a key press).
  const latest = useRef(doc);
  useEffect(() => { latest.current = doc; }, [doc]);

  /** Why something was not accepted, with the name of the field it is in. */
  const refused = useCallback((code: string, path?: string) => {
    const field = path?.split(".").pop();
    // "x" is also a field of its own, so a social account goes by its name.
    if (path?.startsWith("social.")) return `${te(code as never)} (${SOCIAL_NAMES[field as keyof ShopSocial]})`;
    // A setting of the shop's own design has no name that says enough: its group does.
    const group = path?.match(/(?:^|\.)design\.(\w+)\./)?.[1];
    if (group && t.has(`ownDesign.groups.${group}` as never)) return `${te(code as never)} (${t(`ownDesign.groups.${group}` as never)})`;
    return field ? `${te(code as never)} (${t.has(`fields.${field}` as never) ? t(`fields.${field}` as never) : path})` : te(code as never);
  }, [t, te]);

  const commit = useCallback((next: ShopDocument, key?: string) => {
    if (!canEdit) return;
    const before = latest.current;
    latest.current = next;
    const now = Date.now();
    const s = history.current;
    setSteps(key && s.key === key && now - s.at < SAME_STEP_MS
      ? { ...s, future: [], at: now }
      : { past: [...s.past, before].slice(-HISTORY), future: [], key: key ?? null, at: now });
    setDoc(next);
    setDirty(true);
  }, [canEdit, setSteps]);

  const update = useCallback((patch: Partial<ShopDocument>, key?: string) => commit({ ...latest.current, ...patch }, key), [commit]);
  const setTheme = useCallback((patch: Partial<ShopThemeSettings>, key?: string) => commit({ ...latest.current, theme: { ...latest.current.theme, ...patch } }, key), [commit]);
  const sectionPage = sectionPageOf(doc, page);
  const setSections = useCallback((sections: ShopSection[], key?: string) => commit(withSections(latest.current, sectionPage, sections), key), [commit, sectionPage]);
  const setSection = useCallback((id: string, patch: Partial<ShopSection> | ((now: ShopSection) => Partial<ShopSection>), key?: string) => {
    const on = pageOfSection(latest.current, id);
    commit(withSections(latest.current, on, sectionsOf(latest.current, on).map((s) => (s.id === id ? { ...s, ...(typeof patch === "function" ? patch(s) : patch) } : s))), key);
  }, [commit]);

  const full = useCallback(() => {
    if (sectionsOf(latest.current, sectionPage).length < sectionLimit(sectionPage)) return false;
    toast.error(t("tooManyHere", { max: sectionLimit(sectionPage) }));
    return true;
  }, [sectionPage, t]);
  const insertSection = useCallback((section: ShopSection, at: number, above?: boolean) => {
    if (full()) return;
    setSections(putSection(latest.current, sectionPage, withOwnAnchor(section, sectionsOf(latest.current, sectionPage)), at, above));
    setPage(sectionPage);
    select({ kind: "section", id: section.id });
  }, [full, sectionPage, setSections]);
  const reorder = useCallback((next: ShopSection[]) => {
    const now = sectionsOf(latest.current, sectionPage);
    if (next.some((s, i) => s.id !== now[i].id || !!s.above !== !!now[i].above)) setSections(next);
  }, [sectionPage, setSections]);
  const placeSection = useCallback((id: string, before: string | null) => reorder(placePart(latest.current, sectionPage, id, before)), [reorder, sectionPage]);
  const stepSection = useCallback((id: string, by: 1 | -1) => reorder(stepPart(latest.current, sectionPage, id, by)), [reorder, sectionPage]);
  const duplicateSection = useCallback((id: string) => {
    const list = sectionsOf(latest.current, sectionPage);
    const at = list.findIndex((s) => s.id === id);
    if (at >= 0) insertSection({ ...structuredClone(list[at]), id: newId() }, at + 1, !!list[at].above);
  }, [insertSection, sectionPage]);
  const copySection = useCallback((id: string) => {
    const section = allSections(latest.current).find((s) => s.id === id);
    if (!section) return;
    setCopied(structuredClone(section));
    toast.success(t("copied"));
  }, [t]);
  const pasteSection = useCallback((at: number, above?: boolean) => { if (copied) insertSection({ ...structuredClone(copied), id: newId() }, at, above); }, [copied, insertSection]);
  const copyLook = useCallback((style: SectionStyle | undefined) => { setCopiedLook(style ?? {}); toast.success(t("lookCopied")); }, [t]);
  const pasteLook = useCallback((id: string) => { if (copiedLook) setSection(id, (now) => ({ style: pasteStyle(now, copiedLook) })); }, [copiedLook, setSection]);
  const copyBlockLook = useCallback((item: FieldValues) => { setCopiedBlock(item); toast.success(t("lookCopied")); }, [t]);
  const addSaved = useCallback((name: string, section: ShopSection): boolean => {
    const saved = latest.current.saved ?? [];
    if (saved.length >= SHOP_CONTENT_LIMITS.saved) { toast.error(t("savedFull", { max: SHOP_CONTENT_LIMITS.saved })); return false; }
    let kept: ShopSection;
    // A value that is still being typed would stop every later save, and a kept section cannot be corrected.
    try { kept = parseSection({ ...section, hidden: false }, "section"); } catch (error) {
      toast.error(refused("invalid", error instanceof ShopThemeError ? error.field : undefined));
      return false;
    }
    update({ saved: [...saved, { id: newId(), name: name.trim().slice(0, 60), section: kept }] });
    return true;
  }, [refused, t, update]);
  const keepSection = useCallback((id: string, name: string) => {
    const section = allSections(latest.current).find((s) => s.id === id);
    if (section && addSaved(name, section)) toast.success(t("sectionKept"));
  }, [addSaved, t]);
  const removeSection = useCallback((id: string) => {
    setSections(sectionsOf(latest.current, sectionPage).filter((s) => s.id !== id));
    select((current) => (current?.kind === "section" && current.id === id ? null : current));
  }, [sectionPage, setSections]);

  const step = useCallback((direction: "past" | "future") => {
    const steps = history.current;
    if (!steps[direction].length) return;
    const back = direction === "past";
    const target = back ? steps.past[steps.past.length - 1] : steps.future[0];
    setSteps({
      past: back ? steps.past.slice(0, -1) : [...steps.past, latest.current],
      future: back ? [latest.current, ...steps.future] : steps.future.slice(1),
      key: null, at: 0,
    });
    const before = latest.current;
    latest.current = target;
    setDoc(target);
    setDirty(true);
    select((current) => stillSelected(current, before, target));
  }, [setSteps]);

  /** Takes the server's answer. Changes made since `sent` left stay in the draft, still unsaved. */
  const apply = useCallback((data: ThemeEditorView, sent: ShopDocument | null) => {
    // Products the picker found stay known.
    setView((v) => ({ ...data, preview: { ...data.preview, products: [...data.preview.products, ...v.preview.products.filter((p) => !data.preview.products.some((q) => q.id === p.id))] } }));
    setMediaUrls((m) => ({ ...m, ...data.mediaUrls }));
    if (sent && latest.current !== sent) return;
    latest.current = data.draft;
    setDoc(data.draft);
    setDirty(false);
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  /** `sent`: the draft the server works with, when changes made meanwhile must stay. */
  const call = useCallback(async (method: "PUT" | "POST", body: unknown, kind: NonNullable<Busy>, success: string, sent: ShopDocument | null = null) => {
    setBusy(kind);
    const res = await authFetch("/api/commerce/store-site/theme", {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).catch(() => null);
    setBusy(null);
    const data = (await res?.json().catch(() => ({}))) as ThemeEditorView & { code?: string; field?: string };
    if (!res?.ok) {
      const code = typeof data?.code === "string" ? data.code : "invalid";
      // The refused value's path names the section it is in: open it, so the mistake is in view.
      const where = data?.field?.match(SECTION_PATH);
      const own = latest.current.customPages?.[Number(data?.field?.match(/^customPages\.(\d+)\./)?.[1] ?? -1)];
      const design = latest.current.designs?.[Number(data?.field?.match(/^designs\.(\d+)\./)?.[1] ?? -1)];
      const on = (own ? `own:${own.id}` : design ? `design:${design.id}` : where?.[1] ?? "home") as SectionPage;
      const bad = where ? sectionsOf(latest.current, on)[Number(where[2])] : null;
      if (bad) setTab("section", data?.field?.includes(`.${where![2]}.style.`) ? "design" : "content");
      if (bad) { setWorkspace("sections"); setPage(on); select({ kind: "section", id: bad.id }); }
      else if (own) { setWorkspace("pages"); setPage(on); select({ kind: "own", id: own.id }); }
      else if (design) { setWorkspace("pages"); setPage(on); select({ kind: "design", id: design.id }); }
      toast.error(refused(code, data?.field));
      return null;
    }
    apply(data, sent);
    toast.success(success);
    return data;
  }, [apply, refused, setTab]);

  const ready = (d: ShopDocument): ShopDocument => ({ ...d, menu: named(d.menu), footer: { ...d.footer, links: named(d.footer.links) } });
  const save = async () => {
    // Left out with the rest of the nameless rows, its finished links would be lost with it.
    if (latest.current.menu.some((l) => !l.label.trim() && l.under?.some((u) => u.label.trim()))) {
      toast.error(t("menuNameNeeded"));
      setWorkspace("sections");
      select({ kind: "header" });
      return null;
    }
    const crowded = [latest.current.sections, ...Object.values(latest.current.pageSections ?? {}), ...(latest.current.designs ?? []).map((d) => d.sections), ...(latest.current.customPages ?? []).map((p) => p.sections)]
      .some((list) => list.flatMap((s) => (s.type === "blocks" ? s.items : [])).filter((item) => item.kind === "products").length > SHOP_CONTENT_LIMITS.productBlocks);
    if (crowded) { toast.error(t("tooManyLists", { max: SHOP_CONTENT_LIMITS.productBlocks })); return null; }
    return call("PUT", { expectedDraftVersion: view.draftVersion, document: ready(latest.current) }, "save", t("draftSaved"), latest.current);
  };
  const publish = async () => {
    let version = view.draftVersion;
    let sent = latest.current;
    if (dirty) {
      const saved = await save();
      if (!saved) return;
      version = saved.draftVersion;
      // Changes made while it was saving are not in it: they stay in the builder, unsaved.
      sent = saved.draft;
    }
    await call("POST", { action: "publish", expectedDraftVersion: version }, "publish", t("published"), sent);
  };
  const reset = async (body: Record<string, unknown>, kind: "discard" | "restore", message: string) => {
    const done = await call("POST", { ...body, expectedDraftVersion: view.draftVersion }, kind, message);
    if (done) { setSteps(NO_STEPS); select(null); }
    return done;
  };

  // A page that was removed (or undone) leaves the canvas on Home.
  const shown: PreviewPage = (page.startsWith("own:") && !ownPageOf(doc, page)) || (page.startsWith("design:") && !designOf(doc, page)) ? "home" : page;

  // The settings of a product or a list are only there while one is on the canvas.
  const picked: Selection = selection?.kind === "main" && !hasMainSettings(mainPageOf(doc, shown)) ? null : selection;

  const image = useCallback((ref: string | null) => {
    if (!ref) return null;
    if (ref.startsWith("media:")) return mediaUrls[ref.slice(6)] ?? null;
    return /^https:\/\//.test(ref) ? ref : null;
  }, [mediaUrls]);
  const theme = useMemo(() => resolveTheme(doc.template, doc.theme), [doc.template, doc.theme]);

  return (
    <Context.Provider value={{
      view: shownView, doc, theme, canEdit, dirty, busy, update, setTheme, setSection, insertSection, placeSection, stepSection, duplicateSection, removeSection, copied, copySection, pasteSection, copiedLook, copyLook, pasteLook, copiedBlock, copyBlockLook, keepSection, addSaved,
      tabs, setTab,
      undo: () => step("past"), redo: () => step("future"), canUndo: steps.past.length > 0, canRedo: steps.future.length > 0,
      save, publish,
      discard: () => reset({ action: "discard" }, "discard", t("discarded")),
      restore: (number) => reset({ action: "restore", number }, "restore", t("restored", { number })),
      selection: picked, select, workspace, setWorkspace, sectionPage, sections: sectionsOf(doc, sectionPage), page: shown, setPage, image,
      pickImage: (target) => setPicking(() => target), picking, closePicker: () => setPicking(null),
      addMedia: (id, url) => setMediaUrls((m) => ({ ...m, [id]: url })),
      addProducts: (found) => setView((v) => {
        const fresh = found.filter((p) => !v.preview.products.some((q) => q.id === p.id));
        return fresh.length ? { ...v, preview: { ...v.preview, products: [...v.preview.products, ...fresh] } } : v;
      }),
    }}>
      {children}
    </Context.Provider>
  );
}
