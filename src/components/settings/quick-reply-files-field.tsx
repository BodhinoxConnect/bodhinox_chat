"use client";

// The files of a text reply in the saved reply editor (A02, 234, 200): chosen from the media library (an upload there puts
// the file into the library first), shown in the order they are sent.

import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, FileText, Film, Image as ImageIcon, Music, Paperclip, X } from "lucide-react";
import { useTranslations } from "next-intl";

import { MediaPicker } from "@/components/inbox/media-library/media-picker";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { QuickReplyFile } from "@/types";

/** As QUICK_REPLY_FILES_MAX on the server (src/lib/inbox/quick-reply-files.ts, which a browser file cannot import). */
export const REPLY_FILES_MAX = 5;
export type DraftFile = Pick<QuickReplyFile, "id" | "kind" | "filename" | "available">;

const ICON = { image: ImageIcon, video: Film, audio: Music, document: FileText } as const;
const ROW_BUTTON = "size-11 shrink-0 sm:size-9";

/** The list with the file at `from` one place up (-1) or down (1); unchanged at either end. */
export function moveFile<T>(files: T[], from: number, by: -1 | 1): T[] {
  const to = from + by;
  if (to < 0 || to >= files.length) return files;
  const next = [...files];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export function QuickReplyFilesField({ files, onChange }: { files: DraftFile[]; onChange: (files: DraftFile[]) => void }) {
  const t = useTranslations("SettingsRedesign.quickReplies");
  const tc = useTranslations("Inbox.composer");
  const [picking, setPicking] = useState(false);
  const [moved, setMoved] = useState("");
  const addButton = useRef<HTMLButtonElement>(null);

  const move = (index: number, by: -1 | 1) => {
    const next = moveFile(files, index, by);
    if (next === files) return;
    onChange(next);
    setMoved(t("fileMoved", { name: files[index].filename, position: index + by + 1, count: files.length }));
  };
  const remove = (id: string) => {
    onChange(files.filter((file) => file.id !== id));
    // The button that had the focus is gone.
    addButton.current?.focus();
  };

  return (
    <div role="group" aria-label={t("files")} className="space-y-1.5" data-testid="quick-reply-files">
      <p className="text-xs font-medium text-muted-foreground" aria-hidden>{t("files")}</p>
      {files.length > 0 && (
        <ul aria-label={t("files")} className="divide-y divide-separator rounded-xl border">
          {files.map((file, index) => {
            const Icon = ICON[file.kind];
            const gone = file.available === false;
            return (
              <li key={file.id} className="flex min-h-11 items-center gap-1 ps-3 pe-1">
                <Icon className="me-1.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 py-1.5">
                  <span dir="auto" title={file.filename} className={cn("block w-fit max-w-full truncate text-sm", gone ? "text-muted-foreground" : "text-foreground")}>{file.filename}</span>
                  {gone && <span className="block text-xs text-destructive">{t("fileGone")}</span>}
                </span>
                {files.length > 1 && (
                  <>
                    {/* aria-disabled, not disabled: the focus stays on the button that moved the file to an end. */}
                    <Button type="button" variant="ghost" size="icon" className={cn(ROW_BUTTON, "aria-disabled:opacity-40")} aria-disabled={index === 0}
                      aria-label={t("fileUp", { name: file.filename })} onClick={() => move(index, -1)}><ArrowUp className="size-4" /></Button>
                    <Button type="button" variant="ghost" size="icon" className={cn(ROW_BUTTON, "aria-disabled:opacity-40")} aria-disabled={index === files.length - 1}
                      aria-label={t("fileDown", { name: file.filename })} onClick={() => move(index, 1)}><ArrowDown className="size-4" /></Button>
                  </>
                )}
                <Button type="button" variant="ghost" size="icon" className={ROW_BUTTON}
                  aria-label={tc("removeFile", { name: file.filename })} onClick={() => remove(file.id)}><X className="size-4" /></Button>
              </li>
            );
          })}
        </ul>
      )}
      <Button ref={addButton} type="button" variant="outline" className="min-h-11 aria-disabled:opacity-50 sm:min-h-9"
        aria-disabled={files.length >= REPLY_FILES_MAX} onClick={() => files.length < REPLY_FILES_MAX && setPicking(true)}>
        <Paperclip className="size-4" aria-hidden />
        {t("addFile")}
      </Button>
      <p className="text-xs text-muted-foreground">{t("filesHint", { max: REPLY_FILES_MAX })}</p>
      <p role="status" className="sr-only">{moved}</p>
      <MediaPicker open={picking} onOpenChange={setPicking} onPick={({ id, kind, filename }) => {
        if (!files.some((file) => file.id === id)) onChange([...files, { id, kind, filename }]);
      }} />
    </div>
  );
}
