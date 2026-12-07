"use client";

// The Khaga Support composer: the message, files (drop, paste or the paperclip) and the member's
// saved page notes. Files upload at once as the member's drafts and show as chips; the limits of
// plan §3 are checked here before uploading (the server checks them again). Draft files outlive a
// closed panel or a reload: the tray reloads them, and the next message takes them.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { FileText, Loader2, MousePointerClick, Paperclip, Send, X } from "lucide-react";
import { toast } from "sonner";
import { SUPPORT_FILE_LIMITS } from "@/lib/support/file-sniff";
import { SUPPORT_LIMITS } from "@/lib/support/support-input";
import { cn } from "@/lib/utils";
import { supportApi, SupportApiError, type SupportAttachmentView } from "./support-api";
import { ACCEPT, checkFiles, formatBytes } from "./support-files";

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

interface TrayFile {
  key: string;
  name: string;
  size: number;
  state: "uploading" | "ready";
  view: SupportAttachmentView | null;
}

const fromView = (v: SupportAttachmentView): TrayFile => ({ key: v.id, name: v.name, size: v.size, state: "ready", view: v });

export interface ComposerSend { text: string; attachmentIds: string[]; attachNotes: boolean }

export function SupportComposer({ placeholder, notes, defaultAttachNotes, sending, onSend }: {
  placeholder: string;
  /** Saved page notes the member can attach. */
  notes: number;
  defaultAttachNotes: boolean;
  sending: boolean;
  /** Resolves true when the message was sent: the text, chips and notes then clear. */
  onSend: (m: ComposerSend) => Promise<boolean>;
}) {
  const t = useTranslations("KhagaSupport");
  const [text, setText] = useState("");
  const [files, setFiles] = useState<TrayFile[]>([]);
  const [attachNotes, setAttachNotes] = useState(defaultAttachNotes);
  const [dragging, setDragging] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const filesRef = useRef(files);
  useEffect(() => { filesRef.current = files; }, [files]);

  useEffect(() => { input.current?.focus(); }, []);
  // Draft files from before (another tab, a reload): the next message takes them too.
  useEffect(() => {
    let live = true;
    supportApi.draftFiles().then(
      (r) => {
        if (!live) return;
        const known = new Set(filesRef.current.map((f) => f.key));
        const earlier = r.attachments.filter((a) => a.kind === "file" && !known.has(a.id)).map(fromView);
        if (earlier.length) setFiles((prev) => [...earlier, ...prev]);
      },
      () => { /* the tray starts empty */ },
    );
    return () => { live = false; };
  }, []);

  const addFiles = useCallback((list: File[]) => {
    if (!list.length) return;
    const { accepted, refused } = checkFiles(filesRef.current.map((f) => f.size), list);
    for (const r of refused) toast.error(t(`fileRefused.${r.reason}`, { name: r.file.name }));
    for (const file of accepted) {
      const key = `up-${crypto.randomUUID()}`;
      setFiles((prev) => [...prev, { key, name: file.name, size: file.size, state: "uploading", view: null }]);
      supportApi.upload(file, file.name, "file").then(
        ({ attachment }) => setFiles((prev) => prev.map((f) => (f.key === key ? fromView(attachment) : f))),
        (error) => {
          setFiles((prev) => prev.filter((f) => f.key !== key));
          const code = error instanceof SupportApiError ? error.code : "failed";
          toast.error(t.has(`uploadFailed.${code}`) ? t(`uploadFailed.${code}`, { name: file.name }) : t("uploadFailed.failed", { name: file.name }));
        },
      );
    }
  }, [t]);

  const remove = (f: TrayFile) => {
    if (!f.view) return;
    setFiles((prev) => prev.filter((x) => x.key !== f.key));
    supportApi.removeFile(f.view.id).catch(() => {
      setFiles((prev) => (prev.some((x) => x.key === f.key) ? prev : [...prev, f]));
      toast.error(t("removeFileFailed"));
    });
  };

  const uploading = files.some((f) => f.state === "uploading");
  const canSend = !!text.trim() && !sending && !uploading;

  async function submit(event?: React.FormEvent) {
    event?.preventDefault();
    if (!canSend) return;
    const ok = await onSend({
      text: text.trim(),
      attachmentIds: files.flatMap((f) => (f.view ? [f.view.id] : [])),
      attachNotes: attachNotes && notes > 0,
    });
    if (ok) {
      setText("");
      setFiles([]);
      setAttachNotes(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragging(false);
        addFiles(Array.from(e.dataTransfer.files));
      }}
      data-testid="khaga-composer"
      className={cn("border-border/70 relative shrink-0 border-t p-3", dragging && "bg-primary/[0.06]")}
    >
      {dragging && (
        <div className="border-primary/60 text-primary pointer-events-none absolute inset-1.5 z-10 grid place-items-center rounded-2xl border-2 border-dashed bg-background/80 text-[13px] font-semibold">
          {t("dropFiles")}
        </div>
      )}
      {notes > 0 && (
        <label className="text-muted-foreground mb-2 flex cursor-pointer items-center gap-2 text-[12px]">
          <input type="checkbox" checked={attachNotes} onChange={(e) => setAttachNotes(e.target.checked)} className="accent-primary size-4" />
          <MousePointerClick className="size-3.5" />{t("attachNotes", { count: notes })}
        </label>
      )}
      {files.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label={t("filesLabel")}>
          {files.map((f) => (
            <li key={f.key} data-testid="khaga-file-chip"
              className="bg-muted flex max-w-full items-center gap-1.5 rounded-full py-1 pr-1 pl-2.5 text-[12px]">
              {f.state === "uploading" ? <Loader2 className="text-muted-foreground size-3.5 animate-spin" /> : <FileText className="text-muted-foreground size-3.5" />}
              <span className="max-w-[150px] truncate">{f.name}</span>
              <span className="text-muted-foreground tabular-nums">{formatBytes(f.size)}</span>
              <button type="button" onClick={() => remove(f)} disabled={f.state !== "ready"} aria-label={t("removeFile", { name: f.name })}
                className={cn("hover:bg-background grid size-5 place-items-center rounded-full disabled:opacity-40", FOCUS)}>
                <X className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="bg-muted flex items-end gap-1 rounded-[22px] py-1.5 pr-1.5 pl-1.5">
        <button type="button" onClick={() => pick.current?.click()} aria-label={t("attachFiles")} title={t("attachFiles")}
          disabled={files.length >= SUPPORT_FILE_LIMITS.filesPerMessage}
          className={cn("text-muted-foreground hover:bg-background hover:text-foreground grid size-9 shrink-0 place-items-center rounded-full disabled:opacity-40", FOCUS)}>
          <Paperclip className="size-4" />
        </button>
        <input ref={pick} type="file" multiple accept={ACCEPT} className="hidden" tabIndex={-1} aria-hidden
          onChange={(e) => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
        <textarea
          ref={input}
          rows={1}
          value={text}
          maxLength={SUPPORT_LIMITS.message}
          placeholder={placeholder}
          aria-label={t("messageLabel")}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const pasted = Array.from(e.clipboardData.files);
            if (pasted.length) { e.preventDefault(); addFiles(pasted); }
          }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }}
          className="placeholder:text-muted-foreground slim-scroll max-h-32 min-h-9 flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-snug outline-none [field-sizing:content]"
        />
        <button type="submit" disabled={!canSend} aria-label={t("send")} title={t("send")}
          className={cn("bg-primary text-primary-foreground grid size-9 shrink-0 place-items-center rounded-full transition-opacity disabled:opacity-40", FOCUS)}>
          <Send className="size-4" />
        </button>
      </div>
      <p className="text-muted-foreground mt-1.5 px-1 text-[11px] leading-snug">
        {t("privacyHint")} {t("fileLimits", {
          files: SUPPORT_FILE_LIMITS.filesPerMessage,
          each: formatBytes(SUPPORT_FILE_LIMITS.fileBytes),
          total: formatBytes(SUPPORT_FILE_LIMITS.messageBytes),
        })}
      </p>
    </form>
  );
}
