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
import {
  allSections, DESIGNED_PAGES, SHOP_CONTENT_LIMITS, type DesignedPage, type ShopDocument, type ShopModuleId, type ShopPageSlug, type ShopSection,
} from "@/lib/commerce/shop-sections";
import { resolveTheme, type ResolvedShopTheme, type ShopThemeSettings } from "@/lib/commerce/shop-templates";

export type Workspace = "sections" | "theme" | "modules" | "pages" | "history";
export type Device = "desktop" | "tablet" | "phone";
export type SectionPage = "home" | DesignedPage;
export type PreviewPage = SectionPage | ShopPageSlug;
export type Selection =
  | { kind: "section"; id: string; item?: number }
  | { kind: "header" } | { kind: "footer" }
  | { kind: "module"; id: ShopModuleId; item?: number }
  | { kind: "page"; slug: ShopPageSlug }
  | null;
export type Busy = null | "save" | "publish" | "discard" | "restore";

export const newId = () => Math.random().toString(36).slice(2, 10).padEnd(6, "0");

const sectionsOf = (doc: ShopDocument, page: SectionPage): ShopSection[] => (page === "home" ? doc.sections : doc.pageSections?.[page] ?? []);
const withSections = (doc: ShopDocument, page: SectionPage, sections: ShopSection[]): ShopDocument =>
  (page === "home" ? { ...doc, sections } : { ...doc, pageSections: { ...doc.pageSections, [page]: sections } });
const pageOfSection = (doc: ShopDocument, id: string): SectionPage => DESIGNED_PAGES.find((page) => sectionsOf(doc, page).some((s) => s.id === id)) ?? "home";
/** The most sections a page can have. */
export const sectionLimit = (page: SectionPage) => (page === "home" ? SHOP_CONTENT_LIMITS.sections : SHOP_CONTENT_LIMITS.pageSections);

/** Steps kept for undo. */
const HISTORY = 60;
/** Typing in one field within this time is one undo step. */
const SAME_STEP_MS = 900;

interface Steps { past: ShopDocument[]; future: ShopDocument[]; key: string | null; at: number }
const NO_STEPS: Steps = { past: [], future: [], key: null, at: 0 };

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
  setSection: (id: string, patch: Partial<ShopSection>, key?: string) => void;
  insertSection: (section: ShopSection, at: number) => void;
  moveSection: (from: number, to: number) => void;
  duplicateSection: (id: string) => void;
  removeSection: (id: string) => void;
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
  const [steps, setSteps] = useState<Steps>(NO_STEPS);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [selection, select] = useState<Selection>(null);
  // The Online store page links straight to the saved versions.
  const startOn = useSearchParams().get("workspace") === "history" ? "history" : "sections";
  const [workspace, setWorkspace] = useState<Workspace>(startOn);
  const [page, setPage] = useState<PreviewPage>("home");
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>(initial.mediaUrls);
  const [picking, setPicking] = useState<((ref: string) => void) | null>(null);
  // The newest draft, for callbacks that run after a state change (a picked picture, a key press).
  const latest = useRef(doc);
  useEffect(() => { latest.current = doc; }, [doc]);

  const commit = useCallback((next: ShopDocument, key?: string) => {
    if (!canEdit) return;
    const before = latest.current;
    latest.current = next;
    const now = Date.now();
    setSteps((s) => (key && s.key === key && now - s.at < SAME_STEP_MS
      ? { ...s, future: [], at: now }
      : { past: [...s.past, before].slice(-HISTORY), future: [], key: key ?? null, at: now }));
    setDoc(next);
    setDirty(true);
  }, [canEdit]);

  const update = useCallback((patch: Partial<ShopDocument>, key?: string) => commit({ ...latest.current, ...patch }, key), [commit]);
  const setTheme = useCallback((patch: Partial<ShopThemeSettings>, key?: string) => commit({ ...latest.current, theme: { ...latest.current.theme, ...patch } }, key), [commit]);
  const sectionPage: SectionPage = (["home", ...DESIGNED_PAGES] as readonly string[]).includes(page) ? page as SectionPage : "home";
  const setSections = useCallback((sections: ShopSection[], key?: string) => commit(withSections(latest.current, sectionPage, sections), key), [commit, sectionPage]);
  const setSection = useCallback((id: string, patch: Partial<ShopSection>, key?: string) => {
    const on = pageOfSection(latest.current, id);
    commit(withSections(latest.current, on, sectionsOf(latest.current, on).map((s) => (s.id === id ? { ...s, ...patch } : s))), key);
  }, [commit]);

  const full = useCallback(() => {
    if (sectionsOf(latest.current, sectionPage).length < sectionLimit(sectionPage)) return false;
    toast.error(t("tooManyHere", { max: sectionLimit(sectionPage) }));
    return true;
  }, [sectionPage, t]);
  const insertSection = useCallback((section: ShopSection, at: number) => {
    if (full()) return;
    const next = [...sectionsOf(latest.current, sectionPage)];
    next.splice(at, 0, section);
    setSections(next);
    setPage(sectionPage);
    select({ kind: "section", id: section.id });
  }, [full, sectionPage, setSections]);
  const moveSection = useCallback((from: number, to: number) => {
    const list = sectionsOf(latest.current, sectionPage);
    if (from === to || from < 0 || to < 0 || to >= list.length) return;
    const next = [...list];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    setSections(next);
  }, [sectionPage, setSections]);
  const duplicateSection = useCallback((id: string) => {
    const list = sectionsOf(latest.current, sectionPage);
    const at = list.findIndex((s) => s.id === id);
    if (at >= 0) insertSection({ ...structuredClone(list[at]), id: newId() }, at + 1);
  }, [insertSection, sectionPage]);
  const removeSection = useCallback((id: string) => {
    setSections(sectionsOf(latest.current, sectionPage).filter((s) => s.id !== id));
    select((current) => (current?.kind === "section" && current.id === id ? null : current));
  }, [sectionPage, setSections]);

  const step = useCallback((direction: "past" | "future") => {
    if (!steps[direction].length) return;
    const back = direction === "past";
    const target = back ? steps.past[steps.past.length - 1] : steps.future[0];
    setSteps({
      past: back ? steps.past.slice(0, -1) : [...steps.past, latest.current],
      future: back ? [latest.current, ...steps.future] : steps.future.slice(1),
      key: null, at: 0,
    });
    latest.current = target;
    setDoc(target);
    setDirty(true);
    select((current) => (current?.kind === "section" && !allSections(target).some((s) => s.id === current.id) ? null : current));
  }, [steps]);

  const apply = useCallback((data: ThemeEditorView) => {
    setView(data);
    latest.current = data.draft;
    setDoc(data.draft);
    setMediaUrls((m) => ({ ...m, ...data.mediaUrls }));
    setDirty(false);
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const call = useCallback(async (method: "PUT" | "POST", body: unknown, kind: NonNullable<Busy>, success: string) => {
    setBusy(kind);
    const res = await authFetch("/api/commerce/store-site/theme", {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).catch(() => null);
    setBusy(null);
    const data = (await res?.json().catch(() => ({}))) as ThemeEditorView & { code?: string; field?: string };
    if (!res?.ok) {
      const code = typeof data?.code === "string" ? data.code : "invalid";
      // The refused value's path names the section it is in: open it, so the mistake is in view.
      const where = data?.field?.match(/^(?:pageSections\.(product|catalogue|cart)|sections)\.(\d+)\./);
      const on = (where?.[1] ?? "home") as SectionPage;
      const bad = where ? sectionsOf(latest.current, on)[Number(where[2])] : null;
      if (bad) { setWorkspace("sections"); setPage(on); select({ kind: "section", id: bad.id }); }
      const field = data?.field?.split(".").pop();
      toast.error(field ? `${te(code as never)} (${t.has(`fields.${field}` as never) ? t(`fields.${field}` as never) : data.field})` : te(code as never));
      return null;
    }
    apply(data);
    toast.success(success);
    return data;
  }, [apply, t, te]);

  // A menu row still being typed (no label yet) is left out rather than refused.
  const ready = (d: ShopDocument): ShopDocument => ({
    ...d, menu: d.menu.filter((m) => m.label.trim()), footer: { ...d.footer, links: d.footer.links.filter((l) => l.label.trim()) },
  });
  const save = () => call("PUT", { expectedDraftVersion: view.draftVersion, document: ready(latest.current) }, "save", t("draftSaved"));
  const publish = async () => {
    let version = view.draftVersion;
    if (dirty) {
      const saved = await save();
      if (!saved) return;
      version = saved.draftVersion;
    }
    await call("POST", { action: "publish", expectedDraftVersion: version }, "publish", t("published"));
  };
  const reset = async (body: Record<string, unknown>, kind: "discard" | "restore", message: string) => {
    const done = await call("POST", { ...body, expectedDraftVersion: view.draftVersion }, kind, message);
    if (done) { setSteps(NO_STEPS); select(null); }
    return done;
  };

  const image = useCallback((ref: string | null) => {
    if (!ref) return null;
    if (ref.startsWith("media:")) return mediaUrls[ref.slice(6)] ?? null;
    return /^https:\/\//.test(ref) ? ref : null;
  }, [mediaUrls]);
  const theme = useMemo(() => resolveTheme(doc.template, doc.theme), [doc.template, doc.theme]);

  return (
    <Context.Provider value={{
      view, doc, theme, canEdit, dirty, busy, update, setTheme, setSection, insertSection, moveSection, duplicateSection, removeSection,
      undo: () => step("past"), redo: () => step("future"), canUndo: steps.past.length > 0, canRedo: steps.future.length > 0,
      save, publish,
      discard: () => reset({ action: "discard" }, "discard", t("discarded")),
      restore: (number) => reset({ action: "restore", number }, "restore", t("restored", { number })),
      selection, select, workspace, setWorkspace, sectionPage, sections: sectionsOf(doc, sectionPage), page, setPage, image,
      pickImage: (target) => setPicking(() => target), picking, closePicker: () => setPicking(null),
      addMedia: (id, url) => setMediaUrls((m) => ({ ...m, [id]: url })),
    }}>
      {children}
    </Context.Provider>
  );
}
