"use client";

/**
 * Editor top bar (Stage 5 layout, AU9; ManyChat's, December 2026 redesign).
 *
 * One row, so the canvas gets everything below it. Left: back, breadcrumb
 * (Automations › inline-editable name) and the autosave state (Saving… /
 * Saved / Not saved with the reason). Right: Undo, Redo, Preview, then the
 * version bar: Set live (the one filled button) and one ⋮ menu holding
 * everything else in headed groups: Test (Dry run, Test mode on a draft), the
 * Canvas / Simple builder switch, Flow (Settings as a side panel, Save now,
 * Duplicate, Convert, Runs, Versions, Revert, Pause), Danger (Move to Deleted,
 * Delete forever). Labels fold into icons as the
 * editor narrows (container queries). The description lives in Flow settings.
 *
 * Autosave saves 1.5 s after the last edit (use-autosave.ts); when someone
 * else saved a newer draft the bar opens the Reload / Overwrite choice and
 * nothing is overwritten silently.
 *
 * Reads everything from the editor context (`useFlowEditor`) so it stays in
 * sync with whichever view is mutating state; the view, preview and
 * settings controls belong to FlowEditorShell and come in as props.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import {
  ChevronLeft,
  ArrowLeftRight,
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  FlaskConical,
  GitBranch,
  GitFork,
  HeartPulse,
  History,
  List,
  Loader2,
  MoreHorizontal,
  Redo2,
  RotateCcw,
  Save,
  Settings2,
  Smartphone,
  Trash2,
  Undo2,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { DryRunPanel } from "./dry-run-panel";
import { WhyFailingSheet } from "@/components/automation/health/why-failing-sheet";
import { CommentCatchupDialog, showCommentCatchup, type CatchupTrigger } from "@/components/instagram/comment-catchup-dialog";
import { cn } from "@/lib/utils";
import { channelPath, flowEditorPath, flowListPath } from "@/lib/channels/routes";
import { useFlowEditor } from "./flow-editor-state";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { ChannelStatusBanner } from "@/components/channels/channel-gate";
import { EditorMenuGroup, type EditorMenuParts } from "./editor-menu-group";
import { navChannels } from "@/components/layout/page-search-navigation";
import { channelCopyNotice } from "@/lib/flows/copy-notice";
import { flowNodesFor, isOwnScope, triggerAvailableOn } from "@/lib/channels/capabilities";
import { stackTriggers } from "./triggers/trigger-stack";
import { OPEN_VERSIONS_EVENT } from "./version-bar";
import { TestModeFields } from "./flow-settings";
import { authFetch } from "@/lib/auth/client";
import { toast } from "sonner";
import { useEffect, useRef, useState } from "react";
import type { AutosaveStatus } from "./use-autosave";

/** What the save-state chip says (Flows.autosave keys), or null to show nothing. */
export function saveStateView(status: AutosaveStatus, dirty: boolean): { key: "saving" | "saved" | "notSaved" | "notSavedReason"; reason?: "offline" | "failed"; message?: string | null } | null {
  switch (status.kind) {
    case "pending":
    case "saving":
      return { key: "saving" };
    case "error":
      if (status.reason === "server" && status.message) return { key: "notSavedReason", message: status.message };
      return { key: "notSavedReason", reason: status.reason === "offline" ? "offline" : "failed" };
    case "conflict":
      return { key: "notSaved" };
    case "saved":
      return dirty ? { key: "saving" } : { key: "saved" };
    case "idle":
      return dirty ? { key: "saving" } : null;
  }
}

export type EditorView = "canvas" | "list";

export function EditorHeader({ view, onViewChange, previewOpen, onTogglePreview, settingsPanel, lifecycle, inHeader = false }: {
  /** Shown inside the app header (desktop): one row that never wraps. */
  inHeader?: boolean;
  /** Canvas or the simple (list) builder; omitted on a phone without the phone canvas (v2.2-c), where only the list exists. */
  view?: EditorView;
  onViewChange?: (view: EditorView) => void;
  previewOpen?: boolean;
  onTogglePreview?: () => void;
  /** The Flow settings form (FlowEditorShell gives it); ⋮ › Settings opens it as a side panel. */
  settingsPanel?: ReactNode;
  /**
   * The version bar (status, dry run, Set live and the ⋮ menu), given this
   * header's menu items to put in that menu. Absent: the header shows its own ⋮.
   */
  lifecycle?: (menu: EditorMenuParts & { statusEl: HTMLElement | null }) => ReactNode;
} = {}) {
  const router = useRouter();
  const t = useTranslations("Flows.header");
  const tHistory = useTranslations("Flows.history");
  const tList = useTranslations("AutomationList");
  const tAuto = useTranslations("Flows.autosave");
  const confirm = useConfirm();
  const tCanvas = useTranslations("Flows.canvas");
  const tBuilder = useTranslations("Flows.builder");
  const {
    flow,
    state,
    setState,
    dirty,
    save,
    deleteFlow,
    section,
    history,
    saveStatus,
    conflict,
    reloadDraft,
    overwriteDraft,
    flush,
    reveal,
  } = useFlowEditor();
  // Set live on a flow without a name brings the author to the name field.
  const nameRef = useRef<HTMLInputElement>(null);
  // The spot under the name where the version bar shows Live / Draft and unpublished changes.
  const [statusEl, setStatusEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (reveal?.target === "flow" && reveal.field === "name") nameRef.current?.focus();
  }, [reveal]);
  // Runs is another page: save what is pending first, and ask only when that save failed.
  const openRuns = async () => {
    const saved = !dirty || (await flush());
    if (saved || (await confirm({ title: tAuto("leaveWarning"), confirmLabel: tAuto("leave"), destructive: true }))) router.push(`/flows/${flow.id}/runs`);
  };
  const tTest = useTranslations("Flows.testMode");
  const tDryRun = useTranslations("Flows.dryRun");
  const [testOpen, setTestOpen] = useState(false);
  // Opened from the ⋮ menu, so they live out here: the menu's content unmounts when it closes.
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Set live opens Settings at a wrong entry limit, and at what a flow file left open there.
  const [seenReveal, setSeenReveal] = useState(reveal);
  if (reveal !== seenReveal) {
    setSeenReveal(reveal);
    if (reveal?.target === "flow" && /^(fallback_policy\..+|number)$/.test(reveal.field ?? "")) setSettingsOpen(true);
  }
  const testers = (state.test_numbers ?? []).length + (state.test_usernames ?? []).length;
  const [duplicating, setDuplicating] = useState(false);
  // The copy is made from the saved draft, so save what is pending first.
  const duplicate = async () => {
    if (dirty && !(await flush())) return;
    setDuplicating(true);
    try {
      const res = await authFetch(`/api/flows/${flow.id}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(section ? { channel_scope: section } : {}),
      });
      const json = (await res.json().catch(() => ({}))) as { flow?: { id: string; name: string }; error?: string };
      if (!res.ok || !json.flow) throw new Error(json.error ?? t("duplicateFailed"));
      toast.success(t("duplicated", { name: json.flow.name }));
      router.push(flowEditorPath(section, json.flow.id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("duplicateFailed"));
    } finally {
      setDuplicating(false);
    }
  };
  // ManyChat's "Convert channels": a copy of this flow on the other channel, opened in its editor.
  const { data: channelData } = useWorkspaceChannels();
  const tHealth = useTranslations("AutomationHealth");
  const [whyOpen, setWhyOpen] = useState(false);
  // v2.4-a: "Run on recent comments" on a live Instagram automation with a comment trigger (IG_COMMENT_CATCHUP_ENABLED).
  const tCatchup = useTranslations("Flows.catchup");
  const [catchupOpen, setCatchupOpen] = useState(false);
  const stack = stackTriggers(state);
  const commentTriggers = stack.filter((tr) => tr.trigger_type === "ig_comment").map((tr) => tr.config as CatchupTrigger);
  const canCatchup = showCommentCatchup({ commentCatchup: channelData?.commentCatchup, section, status: flow.status,
    triggerTypes: stack.map((tr) => tr.trigger_type) });
  // A website chat or Messenger flow has steps and triggers of its own: it is never converted, and has no channel state or testers.
  const channelState = isOwnScope(section) ? undefined : channelData?.channels?.[section];
  const otherChannel = section === "whatsapp" ? "instagram" : section === "instagram" ? "whatsapp" : null;
  // The copy keeps the trigger and steps and drops extra triggers (the duplicate route): offer it only
  // when the other channel has this flow's one trigger and every one of its steps.
  const canConvert = otherChannel !== null && navChannels(channelData?.enabled).includes(otherChannel)
    && stackTriggers(state).length === 1 && triggerAvailableOn(state.trigger_type, otherChannel, { instagramOrders: channelData?.instagramOrders })
    && state.nodes.every((node) => (flowNodesFor(otherChannel, { productCards: channelData?.productCards }) as readonly string[]).includes(node.node_type));
  const convert = async () => {
    if (!otherChannel || (dirty && !(await flush()))) return;
    setDuplicating(true);
    try {
      const res = await authFetch(`/api/flows/${flow.id}/duplicate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel_scope: otherChannel }),
      });
      const json = (await res.json().catch(() => ({}))) as { flow?: { id: string; name: string }; error?: string; issues?: unknown };
      if (!res.ok || !json.flow) throw new Error(json.error ?? t("duplicateFailed"));
      if (channelCopyNotice(json.issues, []).product) toast.warning(t("converted", { name: json.flow.name }), { description: tList("convertedProduct"), duration: 12000 });
      else toast.success(t("converted", { name: json.flow.name }));
      router.push(channelPath(otherChannel, "flows", json.flow.id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("duplicateFailed"));
    } finally {
      setDuplicating(false);
    }
  };
  const saveView = saveStateView(saveStatus, dirty);
  const backHref = flowListPath(section);
  // The ⋮ menu's items from here, by group; the version bar adds Versions, Revert and Pause to Flow and Move to Deleted to Danger.
  const menuTest = (
    <>
      <DropdownMenuItem onClick={() => setDryRunOpen(true)} data-testid="dry-run-open">
        <FlaskConical className="h-4 w-4" />{tDryRun("open")}
      </DropdownMenuItem>
      {/* AU10: a draft runs only for its test numbers before it goes live. */}
      {state.status === "draft" && !isOwnScope(section) && (
        <DropdownMenuItem onClick={() => setTestOpen(true)}>
          <FlaskConical className="h-4 w-4" />{tTest("menu")}
          {testers > 0 && <span className="ml-auto font-mono text-xs text-muted-foreground">{testers}</span>}
        </DropdownMenuItem>
      )}
    </>
  );
  const menuView = view && onViewChange ? (
          <DropdownMenuRadioGroup aria-label={tBuilder("editorView")} value={view} onValueChange={(v) => onViewChange(v as EditorView)}>
            <DropdownMenuRadioItem value="canvas" closeOnClick>
              <GitFork className="h-4 w-4" />{tCanvas("canvasBuilder")}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="list" closeOnClick>
              <List className="h-4 w-4" />{tCanvas("simpleBuilder")}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
  ) : null;
  const menuFlow = (
    <>
      {settingsPanel && (
        <DropdownMenuItem onClick={() => setSettingsOpen(true)} data-testid="flow-settings-open">
          <Settings2 className="h-4 w-4" />{tBuilder("studioSettings")}
        </DropdownMenuItem>
      )}
      {/* Autosave does the saving; "Save now" stays for anyone who wants it at once. */}
      <DropdownMenuItem onClick={() => void save()} disabled={conflict}>
        <Save className="h-4 w-4" />{tAuto("saveNow")}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => void duplicate()} disabled={duplicating}>
        <Copy className="h-4 w-4" />{t("duplicate")}
      </DropdownMenuItem>
      {canConvert && (
        <DropdownMenuItem onClick={() => void convert()} disabled={duplicating}>
          <ArrowLeftRight className="h-4 w-4" />{t(otherChannel === "instagram" ? "convertToInstagram" : "convertToWhatsapp")}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={() => void openRuns()}>
        <History className="h-4 w-4" />{t("runs")}
        <span className="ml-auto font-mono text-xs text-muted-foreground">{flow.execution_count}</span>
      </DropdownMenuItem>
      {canCatchup && (
        <DropdownMenuItem onClick={() => setCatchupOpen(true)}>
          <RotateCcw className="h-4 w-4" />{tCatchup("menu")}
        </DropdownMenuItem>
      )}
      {channelData?.automationHealth && (
        <DropdownMenuItem onClick={() => setWhyOpen(true)}>
          <HeartPulse className="h-4 w-4" />{tHealth("whyFailing")}
        </DropdownMenuItem>
      )}
    </>
  );
  const menuBottom = (
    <DropdownMenuItem variant="destructive" onClick={() => void deleteFlow()}>
      <Trash2 className="h-4 w-4" />{t("deleteForever")}
    </DropdownMenuItem>
  );
  const menu: EditorMenuParts = { test: menuTest, view: menuView, flow: menuFlow, bottom: menuBottom };

  return (
    // One row (a size container, so labels fold into icons as the editor narrows):
    // every pixel below it belongs to the canvas.
    <div data-support-area="automation.flow-builder.header" className={cn("@container flex items-center gap-x-2 gap-y-1", inHeader ? "min-w-0 flex-1 flex-nowrap" : "flex-wrap px-2 py-1.5 sm:px-3")}>
      {/* ---- left: back · the name, with what state it is in underneath · the channel's warning ---- */}
      <div className={cn("flex min-w-0 flex-1 items-center gap-1.5", !inHeader && "max-sm:basis-full")}>
        {/* A link (not router.push) so the leave guard can hold it while a save is pending. */}
        <Link
          href={backHref}
          title={t("backToFlows")}
          aria-label={t("backToFlows")}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary"
        >
          <ChevronLeft className="h-4 w-4" />
        </Link>
        <div className="flex min-w-0 flex-col justify-center">
          <nav aria-label={t("breadcrumb")} className="flex min-w-0 items-center gap-1">
            <Link href={backHref} className="hidden shrink-0 rounded px-1 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary @7xl:inline">
              {t("automations")}
            </Link>
            <ChevronRight className="hidden h-3.5 w-3.5 shrink-0 text-muted-foreground @7xl:block" aria-hidden />
            {/* As wide as the name (up to 22rem), so the status line and the warning sit close to it. */}
            <input
              ref={nameRef}
              value={state.name}
              aria-invalid={!state.name.trim() || undefined}
              onChange={(e) => setState((s) => ({ ...s, name: e.target.value }))}
              placeholder={t("namePlaceholder")}
              spellCheck={false}
              aria-label={t("namePlaceholder")}
              className="h-6 min-w-[6rem] max-w-[22rem] rounded-md border border-transparent bg-transparent px-1.5 text-base font-bold leading-tight tracking-tight text-foreground outline-none transition-colors [field-sizing:content] hover:bg-muted focus:border-primary focus:bg-transparent focus:shadow-[0_0_0_3px_var(--primary-soft)] aria-[invalid=true]:border-red-500/60"
            />
          </nav>
          {/* Saved / Saving… / Not saved, then the version bar's Live / Draft and unpublished changes (portalled in). */}
          <div data-testid="flow-status" className={cn("flex min-w-0 items-center gap-x-2 gap-y-1 px-1.5 text-[11px] font-medium leading-none", inHeader ? "h-4" : "min-h-4 flex-wrap")}>
            {saveView && (
              <span
                role="status"
                aria-live="polite"
                data-save-state={saveView.key}
                title={saveView.key === "notSavedReason"
                  ? tAuto("notSavedReason", { reason: saveView.message ?? tAuto(saveView.reason ?? "failed") })
                  : undefined}
                className={cn(
                  "inline-flex min-w-0 max-w-[14rem] shrink items-center gap-1",
                  saveView.key === "saved" || saveView.key === "saving" ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400",
                )}
              >
                {saveView.key === "saving" ? <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                  : saveView.key === "saved" ? <Check className="h-3 w-3 shrink-0" /> : <CircleAlert className="h-3 w-3 shrink-0" />}
                <span className="truncate">
                  {saveView.key === "notSavedReason"
                    ? tAuto("notSavedReason", { reason: saveView.message ?? tAuto(saveView.reason ?? "failed") })
                    : tAuto(saveView.key)}
                </span>
              </span>
            )}
            {saveView && <span aria-hidden className="text-muted-foreground/50">·</span>}
            <span ref={setStatusEl} className="flex shrink-0 items-center gap-2" />
            {/* The channel needs setting up or attention: said on this line, with Fix it, not as a pill beside the name. */}
            {channelState && (channelState.state === "setup" || channelState.state === "attention") && (
              <>
                <span aria-hidden className="text-muted-foreground/50">·</span>
                <ChannelStatusBanner state={channelState} inline />
              </>
            )}
          </div>
        </div>
      </div>

      {/* ---- right: undo · redo | preview | Set live · ⋯ (everything else) ---- */}
      <div className={cn("flex max-w-full items-center gap-1", inHeader ? "shrink-0 flex-nowrap" : "flex-wrap")}>
        <Button variant="ghost" size="icon-sm" onClick={history.undo} disabled={!history.canUndo}
          aria-label={tHistory("undo")} title={history.canUndo ? tHistory("undoShortcut") : tHistory("nothingToUndo")}>
          <Undo2 className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="icon-sm" onClick={history.redo} disabled={!history.canRedo}
          aria-label={tHistory("redo")} title={history.canRedo ? tHistory("redoShortcut") : tHistory("nothingToRedo")}>
          <Redo2 className="h-4 w-4" />
        </Button>
        <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border max-sm:hidden" />
        {onTogglePreview && (
          <Button variant="ghost" size="sm" onClick={onTogglePreview} aria-pressed={!!previewOpen}
            aria-label={tCanvas("preview")} title={tCanvas("preview")}
            className={cn(previewOpen && "bg-primary-soft text-primary")}>
            <Smartphone className="h-3.5 w-3.5" /><span className="hidden @4xl:inline">{tCanvas("preview")}</span>
          </Button>
        )}
        <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-border max-sm:hidden" />
        {lifecycle ? lifecycle({ ...menu, statusEl }) : (
          <DropdownMenu>
            <DropdownMenuTrigger aria-label={tCanvas("more")} title={tCanvas("more")}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary">
              <MoreHorizontal className="h-4 w-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              <EditorMenuGroup group="test">{menuTest}</EditorMenuGroup>
              {menuView && <><DropdownMenuSeparator />{menuView}</>}
              <DropdownMenuSeparator />
              <EditorMenuGroup group="flow">
                {menuFlow}
                <DropdownMenuItem onClick={() => window.dispatchEvent(new Event(OPEN_VERSIONS_EVENT))}>
                  <GitBranch className="h-4 w-4" />{t("versionHistory")}
                </DropdownMenuItem>
              </EditorMenuGroup>
              <DropdownMenuSeparator />
              <EditorMenuGroup group="danger">{menuBottom}</EditorMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {/* ⋮ › Dry run: walks the saved draft in a side panel; nothing is sent. */}
      <DryRunPanel open={dryRunOpen} onOpenChange={setDryRunOpen} />

      {/* ⋮ › Settings: the flow's settings as a side panel. */}
      {settingsPanel && (
        <Sheet open={settingsOpen} onOpenChange={setSettingsOpen}>
          <SheetContent side="right" size="md" className="slim-scroll flex w-full flex-col gap-0 overflow-y-auto p-0" data-testid="flow-settings-panel">
            <SheetHeader className="border-border border-b px-4 py-3.5 pr-12">
              <SheetTitle>{tBuilder("studioSettings")}</SheetTitle>
              {/* The panel autosaves with the draft: the same Saving / Saved state as the top bar. */}
              {saveView && (
                <p data-settings-save-state={saveView.key}
                  className={cn("flex min-w-0 items-center gap-1 text-[13px]",
                    saveView.key === "saved" || saveView.key === "saving" ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400")}>
                  {saveView.key === "saving" ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
                    : saveView.key === "saved" ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <CircleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />}
                  <span className="truncate">
                    {saveView.key === "notSavedReason"
                      ? tAuto("notSavedReason", { reason: saveView.message ?? tAuto(saveView.reason ?? "failed") })
                      : tAuto(saveView.key)}
                  </span>
                </p>
              )}
            </SheetHeader>
            {/* The form brings its own padding. */}
            <div>{settingsPanel}</div>
          </SheetContent>
        </Sheet>
      )}
      {channelData?.automationHealth && <WhyFailingSheet item={{ kind: "flow", id: flow.id }} open={whyOpen} onOpenChange={setWhyOpen} />}
      {canCatchup && <CommentCatchupDialog flowId={flow.id} triggers={commentTriggers} open={catchupOpen} onOpenChange={setCatchupOpen} />}

      {/* Test mode: the test numbers (Instagram: usernames), saved with the draft. */}
      <Dialog open={testOpen} onOpenChange={setTestOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{tTest("title")}</DialogTitle>
            <DialogDescription>{tTest("body")}</DialogDescription>
          </DialogHeader>
          {testOpen && <TestModeFields />}
          <DialogFooter>
            <Button onClick={() => setTestOpen(false)}>{tTest("done")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Someone saved a newer draft: autosave stopped until the author picks. */}
      <Dialog open={conflict}>
        <DialogContent showCloseButton={false} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{tAuto("conflictTitle")}</DialogTitle>
            <DialogDescription>{tAuto("conflictBody")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={reloadDraft}>{tAuto("reload")}</Button>
            <Button variant="destructive" onClick={() => void overwriteDraft()}>{tAuto("overwrite")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

