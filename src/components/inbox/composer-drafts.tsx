"use client";

// The files waiting above the text box (A02, 220 and 200): several drafts, each with its own caption and remove button.

import { useEffect } from "react";
import { FileText, Loader2, X } from "lucide-react";
import { useTranslations } from "next-intl";

import { shouldSendOnEnter } from "@/lib/inbox/composer-keyboard";
import { cn } from "@/lib/utils";
import { MEDIA_CAPTION_MAX, type ComposerMediaKind } from "./message-composer";

/** Files in the composer at one time; each becomes its own message. */
export const DRAFTS_MAX = 10;

export interface MediaDraft {
  id: string;
  kind: ComposerMediaKind;
  mediaUrl: string;
  /** Storage path, used to delete the object if the draft is discarded. Empty for a library file, which the library owns. */
  path: string;
  filename: string;
  caption: string;
  /** A02: goes out as a sticker (`kind` image), or as a voice message (`kind` audio, recorded here). */
  sticker?: boolean;
  voice?: boolean;
}

/** Whether a drag carries files (not text or a link, which the browser drops by itself). */
export const dragsFiles = (data: DataTransfer | null): boolean => !!data && Array.from(data.types).includes("Files");

/**
 * The files of a paste, or none when it is text: Office copies text with a picture of it. A copied file may carry its
 * own name as text (macOS); that is still a file.
 */
export function pastedFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files);
  const names = new Set(files.map((file) => file.name));
  const isText = data.getData("text/plain").split(/\r?\n/).some((line) => line.trim() && !names.has(line.trim()));
  return isText ? [] : files;
}

/** A file dropped beside the composer must not open in this tab and take the page, and what was typed, away. */
export function useNoStrayDrop(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const refuse = (event: DragEvent) => {
      if (event.defaultPrevented || !event.dataTransfer || !dragsFiles(event.dataTransfer)) return;
      if (event.target instanceof HTMLInputElement && event.target.type === "file") return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", refuse);
    window.addEventListener("drop", refuse);
    return () => {
      window.removeEventListener("dragover", refuse);
      window.removeEventListener("drop", refuse);
    };
  }, [enabled]);
}

export function ComposerDrafts({
  drafts,
  adding,
  allowCaption,
  onCaptionChange,
  onRemove,
  onSend,
  onCancelAdding,
}: {
  drafts: MediaDraft[];
  /** Files still being made smaller or uploaded. */
  adding: number;
  /** Instagram has no captions. */
  allowCaption: boolean;
  onCaptionChange: (id: string, caption: string) => void;
  /** `byKeyboard`: the button that had the focus is gone, so the focus needs a new place. */
  onRemove: (id: string, byKeyboard: boolean) => void;
  onSend: () => void;
  /** Gives up the files still being added, so that a stuck upload never holds up the message. */
  onCancelAdding: () => void;
}) {
  const t = useTranslations("Inbox.composer");
  return (
    <>
      {drafts.length > 0 && (
        <ul aria-label={t("filesToSend")} data-composer-drafts className="mb-2 flex gap-2 overflow-x-auto pb-1">
          {drafts.map((draft) => (
            <li
              key={draft.id}
              className={cn("border-border bg-muted/40 relative shrink-0 rounded-xl border p-2", draft.kind === "audio" ? "w-64" : "w-44")}
            >
              <div className="flex h-20 items-center justify-center overflow-hidden rounded-lg">
                {draft.kind === "image" && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={draft.mediaUrl} alt="" className={cn("size-full", draft.sticker ? "object-contain" : "object-cover")} />
                )}
                {draft.kind === "video" && <video src={draft.mediaUrl} preload="metadata" muted playsInline aria-hidden className="size-full object-cover" />}
                {draft.kind === "audio" && <audio src={draft.mediaUrl} controls aria-label={draft.filename} className="mt-8 w-full dark:scheme-dark" />}
                {draft.kind === "document" && <FileText className="text-muted-foreground size-8" aria-hidden />}
              </div>
              <p dir="auto" title={draft.filename} className="text-muted-foreground mt-1 truncate text-xs">{draft.filename}</p>
              <button
                type="button"
                onClick={(event) => onRemove(draft.id, event.detail === 0)}
                aria-label={t("removeFile", { name: draft.filename })}
                title={t("removeAttachment")}
                className="bg-background/90 text-foreground hover:bg-background absolute end-1 top-1 grid size-7 place-items-center rounded-full shadow-sm pointer-coarse:size-11"
              >
                <X className="size-4" aria-hidden />
              </button>
              {allowCaption && draft.kind !== "audio" && !draft.sticker && (
                <input
                  dir="auto"
                  value={draft.caption}
                  maxLength={MEDIA_CAPTION_MAX}
                  onChange={(event) => onCaptionChange(draft.id, event.target.value)}
                  onKeyDown={(event) => {
                    if (shouldSendOnEnter(event.nativeEvent, window.matchMedia("(pointer: coarse)").matches)) {
                      event.preventDefault();
                      onSend();
                    }
                  }}
                  aria-label={t("captionFor", { name: draft.filename })}
                  placeholder={t("addCaption")}
                  className="border-border bg-card text-foreground placeholder-muted-foreground focus:border-primary/50 mt-1.5 h-8 w-full rounded-lg border px-2 text-sm outline-none pointer-coarse:h-11"
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <div className={adding ? "text-muted-foreground mb-2 flex items-center gap-1.5 text-xs" : "sr-only"}>
        <p role="status" className="flex items-center gap-1.5">
          {adding > 0 && <><Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />{t("addingFiles", { count: adding })}</>}
        </p>
        {adding > 0 && (
          <button type="button" onClick={onCancelAdding} className="text-foreground hover:bg-muted rounded-md px-2 py-1 font-medium pointer-coarse:min-h-11">
            {t("cancel")}
          </button>
        )}
      </div>
    </>
  );
}
