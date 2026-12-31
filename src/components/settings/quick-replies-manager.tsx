"use client";
import { authFetch } from "@/lib/auth/client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, MessageSquare, Paperclip, Pencil, Plus, Search, Trash2, Zap } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PageLoading } from "@/components/ui/page-loading";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { PrivateMark, QuickReplyLine, quickReplyText } from "@/components/inbox/quick-replies/reply-details";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { SettingsPanelHead } from "./settings-panel-head";
import { QuickReplyFilesField, type DraftFile } from "./quick-reply-files-field";
import {
  InteractiveBuilder,
  blankButtonsPayload,
} from "@/components/interactive/interactive-builder";
import { MediaPicker, type PickedMedia } from "@/components/inbox/media-library/media-picker";
import { quickReplyPreview } from "@/lib/inbox/quick-reply-preview";
import {
  validateInteractivePayload,
  type InteractiveMessagePayload,
} from "@/lib/whatsapp/interactive";
import type { QuickReply, QuickReplyKind } from "@/types";
import { QUICK_REPLY_VARIABLES, appendQuickReplyToken } from "@/lib/inbox/quick-reply-variables";
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSheetFooter } from "./settings-row";

interface DraftState {
  id?: string;
  title: string;
  kind: QuickReplyKind;
  content_text: string;
  interactive_payload: InteractiveMessagePayload;
  /** A02, both ignored while composerTools is off. */
  files: DraftFile[];
  /** "Only me". */
  private: boolean;
  /** Saved for the whole team already: it can no longer be made private. */
  shared: boolean;
  /** A media reply's file; null until one is chosen. */
  media: Pick<PickedMedia, "id" | "kind" | "filename"> | null;
}

function emptyDraft(): DraftState {
  return {
    title: "",
    kind: "text",
    content_text: "",
    interactive_payload: blankButtonsPayload(),
    files: [],
    private: false,
    shared: false,
    media: null,
  };
}

/** The customer-detail chips under a text reply's editor. */
export function QuickReplyVariableChips({ onAdd }: { onAdd: (token: string) => void }) {
  const t = useTranslations("Settings.quickReplies");
  return (
    <div className="space-y-1.5" data-testid="quick-reply-variables">
      <p className="text-xs font-medium text-muted-foreground">{t("variablesTitle")}</p>
      <div className="flex flex-wrap gap-1.5">
        {QUICK_REPLY_VARIABLES.map((v) => {
          const token = `{{${v}}}`;
          return (
            <button
              key={v}
              type="button"
              onClick={() => onAdd(token)}
              className="rounded-full border px-2 py-0.5 font-mono text-xs text-foreground transition-colors hover:bg-muted pointer-coarse:min-h-11"
            >
              {token}
            </button>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        {t("variablesHint", { example: "{{first_name|there}}" })}{" "}
        {t("variablesCustomHint", { example: "{{custom.Field name}}" })}
      </p>
    </div>
  );
}

export function QuickRepliesManager() {
  const t = useTranslations("Settings.quickReplies");
  const confirm = useConfirm();
  const [items, setItems] = useState<QuickReply[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState("");
  // QUICK_REPLY_MEDIA_ENABLED, told by the list.
  const [mediaEnabled, setMediaEnabled] = useState(false);
  const [picking, setPicking] = useState(false);
  const tComposer = useTranslations("Inbox.composer");
  const tSearch = useTranslations("SettingsRedesign.quickReplies");
  const composerTools = useWorkspaceChannels().data?.composerTools === true;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await authFetch("/api/quick-replies", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setItems((data.quick_replies as QuickReply[]) ?? []);
        setMediaEnabled(data.media_enabled === true);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => setDraft(emptyDraft());
  const openEdit = (qr: QuickReply) =>
    setDraft({
      id: qr.id,
      title: qr.title,
      kind: qr.kind,
      content_text: qr.content_text ?? "",
      interactive_payload:
        qr.interactive_payload ?? blankButtonsPayload(),
      files: qr.files ?? [],
      private: !!qr.owner_user_id,
      shared: !qr.owner_user_id,
      media: qr.media && qr.media_id ? { id: qr.media_id, kind: qr.media.type, filename: qr.media.filename } : null,
    });

  const save = useCallback(async () => {
    if (!draft) return;
    if (!draft.title.trim()) {
      toast.error(t("nameRequired"));
      return;
    }
    if (draft.kind === 'interactive') {
      const valid = validateInteractivePayload(draft.interactive_payload);
      if (!valid.ok) { toast.error(valid.error); return; }
    }
    const content =
      draft.kind === "interactive"
        ? { title: draft.title, kind: "interactive", interactive_payload: draft.interactive_payload }
        : draft.kind === "media"
          ? { title: draft.title, kind: "media", media_id: draft.media?.id, media_type: draft.media?.kind, content_text: draft.content_text }
          : { title: draft.title, kind: "text", content_text: draft.content_text };
    const payload = {
      ...content,
      ...(composerTools && draft.kind === "text" ? { file_ids: draft.files.map((file) => file.id) } : {}),
      // Sharing is for good, so an edit names it only when the owner chose it; a reply that stays private says nothing.
      ...(composerTools && !draft.shared && (!draft.id || !draft.private) ? { private: draft.private } : {}),
    };

    setSaving(true);
    try {
      const res = await authFetch(
        draft.id ? `/api/quick-replies/${draft.id}` : "/api/quick-replies",
        {
          method: draft.id ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.code === "file_not_found" ? tSearch("filesChanged") : data.error ?? t("saveError"));
        return;
      }
      toast.success(draft.id ? t("updated") : t("created"));
      setDraft(null);
      await load();
    } catch {
      toast.error(t("saveError"));
    } finally {
      setSaving(false);
    }
  }, [composerTools, draft, load, t, tSearch]);

  const remove = useCallback(
    async (id: string) => {
      if (!(await confirm({ title: t("deleteConfirm"), confirmLabel: t("delete"), destructive: true }))) return;
      const res = await authFetch(`/api/quick-replies/${id}`, { method: "DELETE" });
      if (!res.ok) {
        toast.error(t("deleteError"));
        return;
      }
      await load();
    },
    [confirm, load, t],
  );

  // Search by name, text or the interactive message's preview.
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? items.filter((qr) => composerTools ? `${qr.title}\n${quickReplyText(qr)}`.toLowerCase().includes(needle) : [qr.title, quickReplyPreview(qr)]
      .some((text) => text.toLowerCase().includes(needle)))
    : items;

  return (
    <div data-support-area="settings.quick-replies">
      <SettingsPanelHead title={t("title")} description={t("description")} />

      {/* One card: search and the one Add button on a toolbar along its top, the list below. */}
      <SettingsGroup>
        <div className={`${SETTINGS_ROW_HAIRLINE} flex flex-wrap items-center gap-3 px-4 py-3`}>
          {items.length > 0 && (
            <label className="relative block min-w-0 flex-1 sm:max-w-sm">
              <span className="sr-only">{tSearch("search")}</span>
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={tSearch("search")} className="bg-card pl-8" />
            </label>
          )}
          <Button className="ms-auto max-sm:w-11 max-sm:px-0" onClick={openCreate}>
            <Plus className="h-4 w-4 sm:me-1" />
            <span className="max-sm:sr-only">{t("new")}</span>
          </Button>
        </div>
        {loading ? (
          <SettingsBlock><PageLoading rows={4} /></SettingsBlock>
        ) : items.length === 0 ? (
          <SettingsBlock><EmptyState icon={Zap} title={t("empty")} /></SettingsBlock>
        ) : visible.length === 0 ? (
          <SettingsBlock>
            <EmptyState icon={Search} title={tSearch("noMatch")} body={tSearch("noMatchHint")}
              action={<Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => setQuery("")}>{tSearch("clear")}</Button>} />
          </SettingsBlock>
        ) : (
          visible.map((qr) => (
            <div
              key={qr.id}
              className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 items-center gap-3 px-4 py-3`}
            >
              {qr.kind === "interactive" ? (
                <Zap className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              ) : qr.kind === "media" ? (
                <Paperclip className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              ) : (
                <MessageSquare className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              )}
              <div className="min-w-0 flex-1">
                {composerTools ? (
                  <>
                    <p className="flex min-w-0 items-center gap-2">
                      <span dir="auto" className="truncate text-sm font-medium text-foreground">{qr.title}</span>
                      <PrivateMark qr={qr} />
                    </p>
                    {qr.kind === "media" && !qr.media ? <p className="text-muted-foreground truncate text-sm">{t("fileGone")}</p> : <QuickReplyLine qr={qr} className="text-sm" />}
                  </>
                ) : (
                  <>
                    <p className="truncate text-sm font-medium text-foreground">{qr.title}</p>
                    <p className="truncate text-sm text-muted-foreground">
                      {qr.kind === "media" && !qr.media ? t("fileGone") : quickReplyPreview(qr)}
                    </p>
                  </>
                )}
              </div>
              {/* Edit is the row's action; delete sits in its more menu. */}
              <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="icon" className="size-11 sm:size-9" onClick={() => openEdit(qr)} aria-label={t("edit")}>
                  <Pencil className="h-4 w-4" />
                </Button>
                <SettingsMoreMenu actions={[
                  { label: t("delete"), icon: Trash2, destructive: true, onSelect: () => void remove(qr.id) },
                ]} />
              </div>
            </div>
          ))
        )}
      </SettingsGroup>

      <Sheet open={!!draft} onOpenChange={(o) => !o && setDraft(null)}>
        <SheetContent size="lg" className="w-full gap-4 overflow-y-auto p-4">
          <SheetHeader className="p-0 pr-8">
            <SheetTitle>{draft?.id ? t("edit") : t("new")}</SheetTitle>
          </SheetHeader>
          {draft && (
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">{t("nameLabel")}</label>
                <Input
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                  placeholder={t("namePlaceholder")}
                  aria-label={t("nameLabel")}
                  className="bg-muted text-foreground"
                />
              </div>
              <SegmentedControl<QuickReply["kind"]>
                value={draft.kind}
                onValueChange={(kind) => setDraft({ ...draft, kind })}
                aria-label={t("kindLabel")}
                className="w-full"
                options={[{ value: "text", label: t("kindText") }, { value: "interactive", label: t("kindInteractive") },
                  ...(mediaEnabled ? [{ value: "media" as const, label: t("kindMedia") }] : [])]}
              />
              {draft.kind === "media" ? (
                <div className="space-y-3">
                  <Button type="button" variant="outline" className="min-h-11 max-w-full sm:min-h-9" onClick={() => setPicking(true)}>
                    <Paperclip className="size-4 shrink-0" aria-hidden />
                    <span className="truncate">{draft.media?.filename ?? t("chooseFile")}</span>
                  </Button>
                  {draft.media?.kind !== "audio" && (
                    <Textarea
                      value={draft.content_text}
                      onChange={(e) => setDraft({ ...draft, content_text: e.target.value })}
                      placeholder={tComposer("addCaption")}
                      aria-label={tComposer("addCaption")}
                      maxLength={1024}
                      className="bg-muted text-foreground"
                    />
                  )}
                  <MediaPicker open={picking} onOpenChange={setPicking}
                    onPick={(media) => setDraft((prev) => prev && { ...prev, media })} />
                </div>
              ) : null}
              {draft.kind === "text" ? (
                <Textarea
                  value={draft.content_text}
                  onChange={(e) => setDraft({ ...draft, content_text: e.target.value })}
                  placeholder={t("textPlaceholder")}
                  aria-label={t("textPlaceholder")}
                  className="min-h-28 bg-muted text-foreground"
                />
              ) : null}
              {draft.kind === "text" ? (
                <QuickReplyVariableChips
                  onAdd={(token) => setDraft({ ...draft, content_text: appendQuickReplyToken(draft.content_text, token) })}
                />
              ) : null}
              {draft.kind === "interactive" ? (
                <InteractiveBuilder
                  value={draft.interactive_payload}
                  onChange={(p) => setDraft({ ...draft, interactive_payload: p })}
                />
              ) : null}
              {composerTools && draft.kind === "text" && (
                <QuickReplyFilesField files={draft.files} onChange={(files) => setDraft({ ...draft, files })} />
              )}
              {composerTools && !draft.shared && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-muted-foreground" aria-hidden>{tSearch("audience")}</p>
                  <SegmentedControl<"team" | "me">
                    value={draft.private ? "me" : "team"}
                    onValueChange={(who) => setDraft({ ...draft, private: who === "me" })}
                    aria-label={tSearch("audience")}
                    className="w-full"
                    options={[{ value: "team", label: tSearch("audienceTeam") }, { value: "me", label: tSearch("audienceMe") }]}
                  />
                  <p role="status" className="text-xs text-muted-foreground">{tSearch(draft.private ? "audienceMeHint" : "audienceTeamHint")}</p>
                </div>
              )}
            </div>
          )}
          <SettingsSheetFooter>
            <Button variant="outline" onClick={() => setDraft(null)} disabled={saving}>
              {t("cancel")}
            </Button>
            <Button onClick={save} disabled={saving || !draft?.title.trim() || (draft.kind === 'interactive' ? !validateInteractivePayload(draft.interactive_payload).ok : draft.kind === "media" ? !draft.media : !draft.content_text.trim() && !(composerTools && draft.files.length > 0))}>
              {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {t("save")}
            </Button>
          </SettingsSheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  );
}
