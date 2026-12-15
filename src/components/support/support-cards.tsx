"use client";

// Khaga Support attachment cards (plan §7), the same in the messenger and in the support app:
//   Page note   a 96×60 screenshot thumbnail that opens a lightbox, the element as a monospace chip
//               (`<button/>`) with its safe label, the kind (Bug / Feature / Question; wire value idea), the breadcrumb
//               (or the page path for older notes), and "More details" (note, the member's three
//               answers, route, selector, window size, capture time).
//   File        icon, name, size and Download; images also get a thumbnail.
// Files are read with the member's session (support-api.ts) into object URLs; nothing is cached
// by the browser itself (the route answers no-store).

import { Fragment, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useFormatter, useTranslations } from "next-intl";
import { Download, FileText, FileVideo, Image as ImageIcon, X } from "lucide-react";
import type { SupportAnnotation } from "@/lib/support/support-input";
import { cn } from "@/lib/utils";
import { elementChip } from "./annotation-meta";
import { supportApi, type SupportAttachmentView } from "./support-api";
import { formatBytes } from "./support-files";

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

// One object URL per file for this page's life: thumbnails re-render often.
const urls = new Map<string, Promise<string>>();

/** An object URL for a support file the member may read, or null while loading or when it failed. */
export function useSupportFile(id: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    let pending = urls.get(id);
    if (!pending) {
      pending = supportApi.fileBlob(id).then((blob) => URL.createObjectURL(blob));
      pending.catch(() => urls.delete(id));
      urls.set(id, pending);
    }
    pending.then((u) => { if (live) setUrl(u); }, () => { if (live) setUrl(null); });
    return () => { live = false; };
  }, [id]);
  return id ? url : null;
}

/** A full-size image over the page (portalled to the body, outside the panel); Escape or a click closes it. */
export function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const t = useTranslations("KhagaSupport");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return createPortal(
    <div data-khaga-support="" role="dialog" aria-modal="true" aria-label={alt} onClick={onClose}
      className="animate-in fade-in-0 fixed inset-0 z-[100] grid place-items-center bg-black/75 p-6 backdrop-blur-sm duration-150 motion-reduce:animate-none">
      {/* eslint-disable-next-line @next/next/no-img-element -- a blob: URL of the member's own screenshot */}
      <img src={src} alt={alt} className="max-h-full max-w-full rounded-xl shadow-2xl" />
      <button type="button" onClick={onClose} aria-label={t("close")} title={t("close")}
        className={cn("absolute top-4 right-4 grid size-10 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25", FOCUS)}>
        <X className="size-5" />
      </button>
    </div>,
    document.body,
  );
}

function Thumbnail({ id, alt, className }: { id: string; alt: string; className?: string }) {
  const url = useSupportFile(id);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => url && setOpen(true)} aria-label={alt} title={alt} disabled={!url}
        data-testid="support-thumbnail"
        className={cn("bg-muted relative shrink-0 overflow-hidden rounded-lg ring-1 ring-black/[0.06] dark:ring-white/10", FOCUS, className)}>
        {/* eslint-disable-next-line @next/next/no-img-element -- a blob: URL read with the member's session */}
        {url ? <img src={url} alt="" className="size-full object-cover" /> : <ImageIcon className="text-muted-foreground absolute inset-0 m-auto size-4" />}
      </button>
      {open && url && <Lightbox src={url} alt={alt} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The element chip and its safe label: `<button/>` “Send”. */
export function ElementChip({ element }: { element: SupportAnnotation["element"] }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className="bg-muted text-foreground/80 shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px]">{elementChip(element)}</code>
      {element.label && <span className="min-w-0 truncate text-[12px] font-medium">{element.label}</span>}
    </span>
  );
}

/** A page note attached to a message. */
export function AnnotationCard({ a, index }: { a: SupportAnnotation; index?: number }) {
  const t = useTranslations("KhagaSupport");
  const format = useFormatter();
  const captured = new Date(a.captured_at);
  return (
    <div data-testid="support-annotation-card" className="bg-card w-full rounded-xl p-2 text-left ring-1 ring-black/[0.06] dark:ring-white/10">
      <div className="flex items-start gap-2.5">
        {a.screenshot_id
          ? <Thumbnail id={a.screenshot_id} alt={t("screenshotOf", { number: index ?? 1 })} className="h-[60px] w-[96px]" />
          : <span className="bg-muted text-muted-foreground grid h-[60px] w-[96px] shrink-0 place-items-center rounded-lg text-[11px]">{t("noScreenshot")}</span>}
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 flex-1"><ElementChip element={a.element} /></span>
            {a.test_case?.id && (
              <span data-testid="support-annotation-test-case" title={a.test_case.title}
                className="bg-primary/10 text-primary shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold">
                {a.test_case.id}
              </span>
            )}
            {a.report?.kind && (
              <span data-testid="support-annotation-kind"
                className="bg-muted text-muted-foreground shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold">
                {t(`report.kinds.${a.report.kind}`)}
              </span>
            )}
          </span>
          {a.location?.crumbs.length
            ? <span data-testid="support-annotation-crumbs" title={a.location.crumbs.join(" › ")}
                className="text-muted-foreground truncate text-[11px]">{a.location.crumbs.slice(1, -1).join(" › ")}</span>
            : <span className="text-muted-foreground truncate font-mono text-[11px]">{a.path}</span>}
          <span className="line-clamp-2 text-[12px] leading-snug whitespace-pre-line">{a.note}</span>
        </span>
      </div>
      <details className="group mt-1.5">
        <summary className={cn("text-primary w-fit cursor-pointer list-none rounded-md text-[12px] font-medium", FOCUS)}>{t("moreDetails")}</summary>
        <dl className="text-muted-foreground mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
          <dt>{t("details.note")}</dt><dd className="text-foreground whitespace-pre-line break-words">{a.note}</dd>
          {(["did", "expected", "happened"] as const).map((f) => a.report?.[f] && (
            <Fragment key={f}><dt>{t(`report.${f}`)}</dt><dd className="text-foreground break-words">{a.report[f]}</dd></Fragment>
          ))}
          {a.location?.route && <><dt>{t("details.page")}</dt><dd className="font-mono break-all">{a.location.route}</dd></>}
          <dt>{t("details.selector")}</dt><dd className="font-mono break-all">{a.selector}</dd>
          {a.viewport && <><dt>{t("details.viewport")}</dt><dd className="tabular-nums">{a.viewport.width}×{a.viewport.height}</dd></>}
          {!Number.isNaN(captured.getTime()) && <><dt>{t("details.captured")}</dt><dd>{format.dateTime(captured, { dateStyle: "medium", timeStyle: "short" })}</dd></>}
        </dl>
      </details>
    </div>
  );
}

function FileIcon({ mime }: { mime: string }) {
  const className = "text-muted-foreground size-5";
  if (mime.startsWith("image/")) return <ImageIcon className={className} />;
  if (mime.startsWith("video/")) return <FileVideo className={className} />;
  return <FileText className={className} />;
}

async function download(file: SupportAttachmentView) {
  const blob = await supportApi.fileBlob(file.id);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A file attached to a message: images get a thumbnail, everything gets Download. */
export function FileCard({ file, onDownloadFailed }: { file: SupportAttachmentView; onDownloadFailed?: () => void }) {
  const t = useTranslations("KhagaSupport");
  const image = file.mime.startsWith("image/");
  return (
    <div data-testid="support-file-card" className="bg-card flex w-full items-center gap-2.5 rounded-xl p-2 text-left ring-1 ring-black/[0.06] dark:ring-white/10">
      {image
        ? <Thumbnail id={file.id} alt={file.name} className="size-10" />
        : <span className="bg-muted grid size-10 shrink-0 place-items-center rounded-lg"><FileIcon mime={file.mime} /></span>}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium">{file.name}</span>
        <span className="text-muted-foreground block text-[11px] tabular-nums">{formatBytes(file.size)}</span>
      </span>
      <button type="button" onClick={() => { download(file).catch(() => onDownloadFailed?.()); }}
        aria-label={t("download", { name: file.name })} title={t("downloadShort")}
        className={cn("hover:bg-muted text-muted-foreground hover:text-foreground grid size-8 shrink-0 place-items-center rounded-full", FOCUS)}>
        <Download className="size-4" />
      </button>
    </div>
  );
}
