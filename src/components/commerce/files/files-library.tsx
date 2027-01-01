"use client";

/**
 * Online store → Files: the media library's pictures and files with search and a type filter, upload, where each one is
 * used in the shop, copy link and delete. Listing and upload are the media library's own API.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { FileText, Film, Images, Loader2, Music, Search, Upload } from "lucide-react";

import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { PageHeader } from "@/components/ui/page-header";
import { webFormsNote } from "@/components/inbox/media-library/media-picker";
import { RowPlaceholders } from "@/components/commerce/orders/list-states";
import type { FileUse } from "@/lib/commerce/shop-files";
import { webFormsUiEnabled } from "@/lib/web-forms/config";
import type { MediaKind, MediaLibraryItem, MediaLibraryPage } from "@/lib/inbox/media-library";

const KINDS: MediaKind[] = ["image", "video", "audio", "document"];
const KIND_ICON = { image: Images, video: Film, audio: Music, document: FileText };
type Page = MediaLibraryPage & { can_upload: boolean };

async function load(q: string, kind: MediaKind | "", cursor: string | null): Promise<Page> {
  const params = new URLSearchParams({ ...(q ? { q } : {}), ...(kind ? { kind } : {}), ...(cursor ? { cursor } : {}) });
  const res = await authFetch(`/api/media/library?${params}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`library ${res.status}`);
  return (await res.json()) as Page;
}

export function FilesLibrary() {
  const t = useTranslations("Commerce.shopFiles");
  const [draft, setDraft] = useState("");
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<MediaKind | "">("");
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; page: Page | null } | null>(null);
  /** Pictures that did not load: the icon stands for them. */
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<"more" | "upload" | null>(null);
  const [open, setOpen] = useState<MediaLibraryItem | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = setTimeout(() => setQ(draft.trim()), 300);
    return () => clearTimeout(timer);
  }, [draft]);

  const key = `${q}|${kind}|${attempt}`;
  useEffect(() => {
    let live = true;
    load(q, kind, null).then((page) => { if (live) setAnswer({ key, page }); }).catch(() => { if (live) setAnswer({ key, page: null }); });
    return () => { live = false; };
  }, [q, kind, key]);
  const loading = answer?.key !== key;
  const page = loading ? null : answer.page;
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  async function loadMore() {
    if (!page?.next_cursor) return;
    setBusy("more");
    try {
      const next = await load(q, kind, page.next_cursor);
      // Not over the answer to a newer search.
      setAnswer((now) => (now?.key === key ? { key, page: { ...next, items: [...page.items, ...next.items] } } : now));
    } catch {
      toast.error(t("loadError"));
    } finally {
      setBusy(null);
    }
  }

  async function upload(files: FileList) {
    setBusy("upload");
    try {
      for (const file of Array.from(files)) {
        const form = new FormData();
        form.set("file", file);
        const res = await authFetch("/api/media/library", { method: "POST", body: form }).catch(() => null);
        if (!res?.ok) {
          const json = (await res?.json().catch(() => null)) as { error?: string } | null;
          toast.error(json?.error ?? t("uploadError", { name: file.name }));
        }
      }
    } finally {
      setBusy(null);
      reload();
    }
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5" data-support-area="commerce.files">
      <PageHeader className="mb-0" titleInBar title={t("title")}
        primaryAction={page?.can_upload ? (
          <Button className="min-h-11 sm:min-h-9" disabled={busy !== null} onClick={() => input.current?.click()}>
            {busy === "upload" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Upload className="size-4" aria-hidden />} {t("upload")}
          </Button>
        ) : undefined}>
        <div className="relative min-w-0 flex-1 basis-52 sm:max-w-80">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input value={draft} maxLength={100} onChange={(e) => setDraft(e.target.value)} aria-label={t("search")} placeholder={t("search")} className="min-h-11 ps-8 sm:min-h-9" />
        </div>
        <OptionSelect fit aria-label={t("type")} value={kind} onValueChange={(v) => setKind(v as MediaKind | "")}
          options={[{ value: "", label: t("allTypes") }, ...KINDS.map((k) => ({ value: k, label: t(`kinds.${k}`) }))]} />
      </PageHeader>
      <input ref={input} type="file" multiple hidden aria-label={t("upload")}
        onChange={(e) => { if (e.target.files?.length) void upload(e.target.files).then(() => { e.target.value = ""; }); }} />

      {loading ? <RowPlaceholders label={t("loading")} />
        : !page ? <InlineError message={t("loadError")} onRetry={reload} />
          : page.items.length === 0 ? <EmptyState icon={Images} title={q || kind ? t("noMatches") : t("empty")} />
            : (
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                {page.items.map((item) => {
                  const Icon = KIND_ICON[item.kind];
                  return (
                    <li key={item.id} className="min-w-0">
                      <button type="button" onClick={() => setOpen(item)} className="w-full overflow-hidden rounded-xl border bg-card text-start hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-primary">
                        <span className="flex aspect-square items-center justify-center bg-muted">
                          {item.kind === "image" && !broken.has(item.id)
                            // eslint-disable-next-line @next/next/no-img-element -- the private media proxy, not a static asset
                            ? <img src={item.url} alt="" loading="lazy" onError={() => setBroken((old) => new Set(old).add(item.id))} className="size-full object-cover" />
                            : <Icon className="size-8 text-muted-foreground" aria-hidden />}
                        </span>
                        <span className="block truncate px-2 py-1.5 text-xs" title={item.filename}>{item.filename}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
      {page?.next_cursor && (
        <div className="flex justify-center">
          <Button variant="outline" className="min-h-11 sm:min-h-9" disabled={busy !== null} onClick={() => void loadMore()}>
            {busy === "more" && <Loader2 className="size-4 animate-spin" aria-hidden />} {t("loadMore")}
          </Button>
        </div>
      )}
      {open && <FileDialog key={open.id} item={open} onClose={() => setOpen(null)} onDeleted={() => { setOpen(null); reload(); }} />}
    </div>
  );
}

function FileDialog({ item, onClose, onDeleted }: { item: MediaLibraryItem; onClose: () => void; onDeleted: () => void }) {
  const t = useTranslations("Commerce.shopFiles");
  const tm = useTranslations("MediaLibrary");
  const locale = useLocale();
  // undefined while loading, null when it could not be read.
  const [uses, setUses] = useState<FileUse[] | null | undefined>(undefined);
  const [confirming, setConfirming] = useState(false);
  const [broken, setBroken] = useState(false);
  const Icon = KIND_ICON[item.kind];

  useEffect(() => {
    let live = true;
    authFetch(`/api/commerce/shop-files/${item.id}`, { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { uses: FileUse[] }).uses : null))
      .catch(() => null)
      .then((value) => { if (live) setUses(value); });
    return () => { live = false; };
  }, [item.id]);

  const size = new Intl.NumberFormat(locale, { style: "unit", unit: "kilobyte", maximumFractionDigits: 0 }).format(Math.max(item.byte_size / 1024, 1));
  const labelOf = (u: FileUse) => (u.name ? `${t(`useKinds.${u.kind}`)}: ${u.name}` : t(`useKinds.${u.kind}`));

  async function copy() {
    try {
      await navigator.clipboard.writeText(new URL(item.url, window.location.origin).toString());
      toast.success(t("copied"));
    } catch {
      toast.error(t("copyError"));
    }
  }

  async function remove() {
    const res = await authFetch(`/api/commerce/shop-files/${item.id}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      const json = (await res?.json().catch(() => null)) as { error?: string } | null;
      toast.error(json?.error ?? t("deleteError"));
      return;
    }
    const forms = webFormsNote(await res.json().catch(() => ({})));
    if (forms) toast.info(tm(forms.key, { forms: forms.names }));
    onDeleted();
  }

  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-all pe-8">{item.filename}</DialogTitle>
        </DialogHeader>
        {item.kind === "image" && (broken ? (
          <span className="flex h-32 w-full items-center justify-center rounded-lg bg-muted"><Icon className="size-8 text-muted-foreground" aria-hidden /></span>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element -- the private media proxy, not a static asset
          <img src={item.url} alt={item.filename} onError={() => setBroken(true)} className="max-h-[35dvh] w-full rounded-lg bg-muted object-contain" />
        ))}
        <p className="text-xs text-muted-foreground">{size}</p>
        <div className="space-y-1">
          <p className="text-sm font-medium">{t("usedIn")}</p>
          {uses === undefined ? <p className="text-sm text-muted-foreground">{t("loading")}</p>
            : uses === null ? <p className="text-sm text-destructive" role="alert">{t("usesError")}</p>
              : uses.length === 0 ? <p className="text-sm text-muted-foreground">{t("notUsed")}</p>
                : (
                  <ul className="max-h-32 overflow-y-auto text-sm">
                    {uses.map((u, i) => <li key={i} className="break-words">{labelOf(u)}</li>)}
                  </ul>
                )}
        </div>
        <DialogFooter>
          <Button variant="outline" className="min-h-11 sm:min-h-9" onClick={() => void copy()}>{t("copyLink")}</Button>
          {item.can_delete && (
            <Button variant="destructive" className="min-h-11 sm:min-h-9" disabled={uses === undefined || uses === null} onClick={() => setConfirming(true)}>{t("delete")}</Button>
          )}
        </DialogFooter>
      </DialogContent>
      <ConfirmDialog open={confirming} onOpenChange={setConfirming} destructive title={t("deleteTitle")}
        body={`${t(uses?.length ? "deleteUsedBody" : "deleteBody")}${webFormsUiEnabled() ? ` ${t("deleteWebForm")}` : ""}`} confirmLabel={t("delete")} onConfirm={remove} />
    </Dialog>
  );
}
