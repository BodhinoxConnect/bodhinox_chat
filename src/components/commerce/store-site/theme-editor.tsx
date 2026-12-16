"use client";

/**
 * Commerce → Online store → Edit theme: the store builder, on the whole screen (the dashboard shell hides its sidebar and
 * header here). A strip of five workspaces (sections, theme, modules, pages, history) with the open one beside it, the live shop in
 * the middle and the settings of the one thing that is selected on the right; on narrower screens the settings take the left
 * panel's place, and on phones the panel and the preview swap. "Save draft" never changes the live shop; "Publish" does, and keeps a version to go back
 * to. Admins edit; agents look (the API and RLS enforce the same rule). Every value is validated again on the server
 * (shop-sections.ts).
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import {
  Blocks, Ellipsis, ExternalLink, Eye, FileText, History, Layers, Loader2, LogOut, Monitor, Palette, Pencil, Redo2, Smartphone, Tablet, Trash2, Undo2, type LucideIcon,
} from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { useMatchMedia } from "@/hooks/use-match-media";
import { cn } from "@/lib/utils";
import { FeatureLocked } from "@/components/billing/feature-locked";
import { MediaPicker } from "@/components/inbox/media-library/media-picker";
import { Button, buttonVariants } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { InlineError } from "@/components/ui/inline-error";
import { OptionSelect } from "@/components/ui/option-select";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SHOP_PAGE_SLUGS } from "@/lib/commerce/shop-sections";
import { currentTheme } from "@/lib/commerce/shop-theme-library";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import { BuilderProvider, useBuilder, type Device, type PreviewPage, type Workspace } from "./builder-context";
import { Canvas } from "./builder-canvas";
import { Inspector } from "./builder-inspector";
import { HistoryPanel, ModulesPanel, PagesPanel, SectionsPanel, type OpenSections } from "./builder-panels";
import { SectionPicker } from "./builder-picker";
import { ThemePanel } from "./builder-theme";
import { StoreWriterDialog } from "./builder-writer";
import { canRemoveItem } from "./builder-blocks";
import { ThemeGallery } from "./theme-gallery";

const WORKSPACES: { id: Workspace; icon: LucideIcon }[] = [
  { id: "sections", icon: Layers }, { id: "theme", icon: Palette }, { id: "modules", icon: Blocks }, { id: "pages", icon: FileText }, { id: "history", icon: History },
];
const STORE = "/commerce/store";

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

function Builder() {
  const ts = useTranslations("Commerce.storeSite");
  const themes = useTranslations("Commerce.storeThemes");
  const b = useBuilder();
  const { workspace, setWorkspace, selection, select, undo, redo, save, dirty, busy, canEdit, doc, sections, setSection, copied, copySection, pasteSection, removeSection } = b;
  const wide = useMatchMedia("(min-width: 1180px)");
  // Where there is room the settings stay beside the shop; else they come with a selection and leave the shop the space after it.
  const roomy = useMatchMedia("(min-width: 1440px)");
  const phone = !useMatchMedia("(min-width: 1024px)");
  const [device, setDevice] = useState<Device | null>(null);
  const shown = device ?? (phone ? "phone" : "desktop");
  const [adding, setAdding] = useState<number | null>(null);
  const [open, setOpen] = useState<OpenSections>({});
  const [browsing, setBrowsing] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [writing, setWriting] = useState(false);

  const add = useCallback((at: number) => { setWorkspace("sections"); setAdding(at); setPreviewing(false); }, [setWorkspace]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const key = e.key.toLowerCase();
      const typing = e.target instanceof HTMLElement && !!e.target.closest("input, textarea, select, [contenteditable]");
      if ((e.ctrlKey || e.metaKey) && key === "s") { e.preventDefault(); if (canEdit && dirty && !busy) void save(); return; }
      // In a field the browser's own undo works on the words being typed.
      if (typing) return;
      if ((e.ctrlKey || e.metaKey) && (key === "y" || (key === "z" && e.shiftKey))) { e.preventDefault(); redo(); return; }
      if ((e.ctrlKey || e.metaKey) && key === "z") { e.preventDefault(); undo(); return; }
      // An open dialog or menu takes the keys; the shop's own ones inside the preview do not count.
      if ([...document.querySelectorAll("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]")].some((el) => !el.closest("[data-canvas]"))) return;
      const at = selection?.kind === "section" ? sections.findIndex((s) => s.id === selection.id) : -1;
      const item = selection?.kind === "section" ? selection.item : undefined;
      // Escape steps out: from a block to its section, then to nothing.
      if (key === "escape") {
        select(at >= 0 && item !== undefined ? { kind: "section", id: sections[at].id } : selection?.kind === "module" && selection.item !== undefined ? { kind: "module", id: selection.id } : null);
        return;
      }
      if (!canEdit) return;
      const plain = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey;
      if (plain && key === "c" && at >= 0 && getSelection()?.isCollapsed !== false) { e.preventDefault(); copySection(sections[at].id); }
      else if (plain && key === "v" && copied) { e.preventDefault(); pasteSection(at >= 0 ? at + 1 : sections.length); }
      else if (key === "delete" && at >= 0) {
        e.preventDefault();
        const section = sections[at];
        if (item === undefined || !section.items[item]) removeSection(section.id);
        else if (canRemoveItem(section)) { setSection(section.id, { items: section.items.filter((_, i) => i !== item) }); select({ kind: "section", id: section.id }); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, canEdit, copied, copySection, dirty, pasteSection, redo, removeSection, save, sections, select, selection, setSection, undo]);

  const preset = currentTheme(doc);
  const themeName = preset ? themes(`themes.${preset.id}.name` as never) : ts(`templates.${doc.template}.name`);
  // On narrow screens the settings take the list's place; a module switched on or a row tapped opens them there.
  const settingsInPanel = !wide && !!selection && adding === null;
  const panel = settingsInPanel ? <Inspector onBack={() => select(null)} />
    : adding !== null ? <SectionPicker at={adding} onClose={() => setAdding(null)} />
    : workspace === "sections" ? <SectionsPanel onAdd={add} onWrite={() => setWriting(true)} open={open} onOpen={setOpen} />
    : workspace === "theme" ? <ThemePanel themeName={themeName} onBrowse={() => { setBrowsing(true); setPreviewing(true); }} />
    : workspace === "modules" ? <ModulesPanel />
    : workspace === "pages" ? <PagesPanel /> : <HistoryPanel />;

  return (
    <>
      <TopBar device={shown} onDevice={setDevice} phone={phone} previewing={previewing} onPreview={setPreviewing} onHistory={() => { setWorkspace("history"); setAdding(null); select(null); setPreviewing(false); }} />
      <div className="flex min-h-0 flex-1 flex-col-reverse lg:flex-row">
        <Rail onPick={() => { setAdding(null); setBrowsing(false); setPreviewing(false); select(null); }} />
        <div className={cn("min-h-0 w-full flex-1 flex-col border-border bg-card lg:flex lg:flex-none lg:border-r", wide ? "lg:w-72" : "lg:w-80", previewing ? "hidden" : "flex")}>{panel}</div>
        <div className={cn("min-h-0 min-w-0 flex-1 flex-col bg-muted/60 p-3 lg:flex", previewing ? "flex" : "hidden")}>
          {browsing
            ? <div className="min-h-0 flex-1 overflow-y-auto rounded-2xl border border-border bg-card p-4 sm:p-6"><Gallery onClose={() => setBrowsing(false)} /></div>
            : <Canvas device={shown} onAdd={add} onPick={() => setAdding(null)} />}
          {/* On a phone the settings of what was tapped slide up under the page, which stays in view while they change. */}
          {phone && previewing && !browsing && selection && (
            <div className="-mx-3 -mb-3 mt-3 flex h-[52%] shrink-0 flex-col overflow-hidden rounded-t-2xl border-t border-border bg-card shadow-[0_-8px_24px_rgba(0,0,0,0.12)] motion-safe:animate-in motion-safe:slide-in-from-bottom">
              <Inspector onBack={() => select(null)} />
            </div>
          )}
        </div>
        {wide && (roomy || selection) && <aside className="flex w-80 shrink-0 flex-col border-l border-border bg-card"><Inspector outlined={workspace === "sections" && adding === null} /></aside>}
      </div>
      <Pictures />
      <StoreWriterDialog open={writing} onOpenChange={setWriting} />
    </>
  );
}

function Rail({ onPick }: { onPick: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { workspace, setWorkspace } = useBuilder();
  return (
    <nav aria-label={t("workspaces")} className="flex shrink-0 justify-around border-t border-border bg-card px-1 py-1 lg:flex-col lg:justify-start lg:gap-1 lg:border-r lg:border-t-0 lg:p-1.5">
      {WORKSPACES.map(({ id, icon: Icon }) => {
        const on = workspace === id;
        return (
          <button key={id} type="button" aria-current={on ? "page" : undefined} title={t(`rail.${id}`)} onClick={() => { setWorkspace(id); onPick(); }}
            className={cn("flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl px-0.5 py-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring lg:size-10 lg:min-h-0 lg:flex-none pointer-coarse:lg:size-11",
              on ? "bg-primary-soft text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
            <Icon className="size-5" aria-hidden />
            <span className="max-w-full truncate lg:sr-only">{t(`rail.${id}`)}</span>
          </button>
        );
      })}
    </nav>
  );
}

function TopBar({ device, onDevice, phone, previewing, onPreview, onHistory }: {
  device: Device; onDevice: (d: Device) => void; phone: boolean; previewing: boolean; onPreview: (on: boolean) => void; onHistory: () => void;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const tp = useTranslations("ShopPublic");
  const router = useRouter();
  const confirm = useConfirm();
  const { view, doc, dirty, busy, canEdit, undo, redo, canUndo, canRedo, save, publish, discard, page, setPage } = useBuilder();
  const status = dirty ? t("statusUnsaved") : view.hasDraft ? t("statusDraft") : t("statusLive");

  const leave = async () => {
    if (dirty && !(await confirm({ title: t("leaveTitle"), body: t("leaveBody"), confirmLabel: t("leave"), destructive: true }))) return;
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
        <div className="min-w-0 max-[359px]:sr-only lg:flex lg:items-center lg:gap-2.5">
          <h1 className="truncate text-sm font-semibold leading-tight">{view.preview.name}</h1>
          <p role="status" className="flex items-center gap-1.5 truncate text-xs text-muted-foreground lg:min-w-0 lg:rounded-full lg:bg-muted lg:px-2.5 lg:py-1">
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dirty || view.hasDraft ? "bg-amber-500" : "bg-emerald-500")} /><span className="truncate">{status}</span>
          </p>
        </div>
      </div>

      <div className="order-last flex w-full items-center gap-2 lg:order-none lg:w-auto">
        <OptionSelect fit className="lg:max-w-56" aria-label={t("previewOf")} value={page} onValueChange={(v) => setPage(v as PreviewPage)}
          options={[
            { value: "home", label: tp("home") }, { value: "product", label: t("pageNames.product") }, { value: "catalogue", label: t("pageNames.catalogue") }, { value: "cart", label: tp("cart") },
            ...(doc.customPages ?? []).map((p) => ({ value: `own:${p.id}`, label: p.title || t("newPageName") })),
            ...SHOP_PAGE_SLUGS.map((slug) => ({ value: slug, label: tp(`pages.${slug}`) })),
          ]} />
        {phone && canEdit && <div className="flex items-center sm:hidden">{history}</div>}
        {phone && (
          <Button type="button" variant="outline" className="ml-auto" onClick={() => onPreview(!previewing)}>{previewing ? <Pencil /> : <Eye />}{previewing ? t("edit") : t("preview")}</Button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 lg:flex-1 lg:justify-end">
        {!phone && (
          <SegmentedControl size="sm" aria-label={t("device")} value={device} onValueChange={onDevice}
            options={sizes.map(({ value, label, icon: Icon }) => ({ value, label: <><Icon className="size-4" aria-hidden /><span className="sr-only">{label}</span></> }))} />
        )}
        {canEdit && (
          <div className="hidden items-center sm:flex">{history}</div>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button type="button" size="icon" variant="ghost" aria-label={t("more")} />}><Ellipsis /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem render={<a href={`/s/${view.preview.handle}`} target="_blank" rel="noopener noreferrer" />}><ExternalLink />{t("viewStore")}</DropdownMenuItem>
            <DropdownMenuItem onClick={onHistory}><History />{t("tabs.history")}</DropdownMenuItem>
            {canEdit && view.hasDraft && !dirty && <DropdownMenuItem variant="destructive" disabled={!!busy} onClick={throwAway}><Trash2 />{t("discard")}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
        {canEdit && (
          <>
            <Button type="button" variant="outline" disabled={!!busy || !dirty} onClick={save}>
              {busy === "save" && <Loader2 className="animate-spin" />}<span className="sm:hidden">{t("saveShort")}</span><span className="max-sm:hidden">{t("saveDraft")}</span>
            </Button>
            <Button type="button" disabled={!!busy || (!dirty && !view.hasDraft)} onClick={publish}>{busy === "publish" && <Loader2 className="animate-spin" />}{t("publish")}</Button>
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
