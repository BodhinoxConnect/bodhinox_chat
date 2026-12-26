"use client";

/**
 * Commerce -> Reviews -> Import reviews (backlog 335): a CSV file of reviews collected in another app. The good rows arrive as
 * pending reviews, the others are listed with the reason; one button publishes what still waits from a file. Renders nothing
 * while REVIEW_TOOLS_ENABLED is off. The server checks the size, the rows and the products; nothing here is trusted.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { authFetch } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { InlineError } from "@/components/ui/inline-error";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ErrorTable } from "@/components/commerce/catalogue-admin/csv-dialog";
import type { ReviewImportFile, ReviewImportResult } from "@/lib/commerce/review-import";
import { REVIEW_IMPORT_LIMITS } from "@/lib/commerce/reviews";

const URL = "/api/commerce/reviews/import";
/** What a refused file says; anything else is "failed". */
const FILE_ERRORS: Record<string, string> = { csv_too_large: "tooLarge", csv_too_many_rows: "tooManyRows", csv_empty: "empty", invalid: "columns" };

type Answer = { result?: ReviewImportResult; available?: boolean; files?: ReviewImportFile[]; published?: number; code?: string };
const ask = async (url: string, init?: RequestInit): Promise<Answer & { ok: boolean }> => {
  const res = await authFetch(url, init ?? { cache: "no-store" }).catch(() => null);
  return { ...((await res?.json().catch(() => null)) as Answer | null), ok: res?.ok ?? false };
};

export function ReviewsImport({ onChanged }: { onChanged: () => void }) {
  const t = useTranslations("Commerce.reviews");
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    void ask(URL).then((r) => { if (live) setAvailable(r.available === true); });
    return () => { live = false; };
  }, []);
  if (!available) return null;
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}><Upload className="h-4 w-4" aria-hidden />{t("import.title")}</Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent size="lg" className="w-full gap-0">
          {open && <ImportSheet onChanged={onChanged} onClose={() => setOpen(false)} />}
        </SheetContent>
      </Sheet>
    </>
  );
}

function ImportSheet({ onChanged, onClose }: { onChanged: () => void; onClose: () => void }) {
  const t = useTranslations("Commerce.reviews");
  const tc = useTranslations("Commerce.catalogue.csv");
  const format = useFormatter();
  const input = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  /** "file" while one is read, or the id of the file being published. */
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReviewImportResult | null>(null);
  const [files, setFiles] = useState<ReviewImportFile[]>([]);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    const r = await ask(URL);
    setFailed(!r.files);
    if (r.files) setFiles(r.files);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on open, as the other import sheets do
    void load();
  }, [load]);

  async function pick(file: File | undefined) {
    if (input.current) input.current.value = ""; // the same file can be chosen again after a correction
    if (!file) return;
    setFileName(file.name);
    setResult(null);
    setError(null);
    if (file.size > REVIEW_IMPORT_LIMITS.bytes) return setError("tooLarge");
    setBusy("file");
    const text = await file.text().catch(() => null);
    const r = text === null ? null : await ask(URL, { method: "POST", headers: { "Content-Type": "text/csv; charset=utf-8" }, body: text });
    setBusy(null);
    if (!r?.ok || !r.result) return setError(FILE_ERRORS[r?.code ?? ""] ?? "failed");
    setResult(r.result);
    if (r.result.added) { onChanged(); void load(); }
  }

  async function publish(id: string) {
    setBusy(id);
    const r = await ask(`${URL}/${encodeURIComponent(id)}/publish`, { method: "POST" });
    setBusy(null);
    if (!r.ok) return void toast.error(t("saveError"));
    toast.success(t("import.published", { count: r.published ?? 0 }));
    onChanged();
    void load();
  }

  const fields: Record<string, string> = { product: t("product"), stars: t("rating"), date: t("import.fields.date"), text: t("import.fields.text") };
  return (
    <>
      <SheetHeader>
        <SheetTitle>{t("import.title")}</SheetTitle>
        <SheetDescription>{t("import.description")}</SheetDescription>
      </SheetHeader>
      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
        <FormRows>
          <FormRow label={tc("file")} help={fileName ? <span className="break-all">{fileName}</span> : undefined}>
            <input ref={input} type="file" accept=".csv,text/csv" className="hidden" tabIndex={-1} aria-hidden onChange={(e) => void pick(e.target.files?.[0])} />
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => input.current?.click()}>
              <Upload className="h-4 w-4" aria-hidden />{tc(fileName ? "changeFile" : "chooseFile")}
            </Button>
          </FormRow>
        </FormRows>
        <p className="text-[13px] text-muted-foreground">{t("import.rules")}</p>
        {busy === "file" && <div className="flex justify-center p-2"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label={tc("working")} /></div>}
        {error && <p role="alert" className="rounded-lg bg-destructive/10 p-2 text-sm text-destructive">{t(`import.errors.${error}`)}</p>}
        {result && (
          <>
            <p role="status" className="rounded-2xl bg-muted/60 p-3 text-sm">
              {t("import.result", { added: result.added, duplicates: result.duplicates, skipped: result.skipped })}
            </p>
            {/* The reason wraps, so a phone shows all of it. */}
            <div className="[&_td:last-child]:whitespace-normal">
              <ErrorTable errors={result.errors} title={t("import.errorsTitle")} fieldName={(f) => fields[f] ?? f} codeName={(c) => t(`import.codes.${c}`)} />
            </div>
          </>
        )}
        {failed && <InlineError message={t("loadError")} onRetry={() => void load()} className="py-4" />}
        {files.length > 0 && (
          <section className="space-y-2" aria-labelledby="review-files">
            <h3 id="review-files" className="text-sm font-semibold">{t("filters.pending")}</h3>
            <ul className="divide-y divide-separator rounded-2xl bg-muted/60 px-3 text-sm">
              {files.map((f) => (
                <li key={f.id} className="flex min-h-12 flex-wrap items-center justify-between gap-2 py-2">
                  <span>{t("import.importedOn", { date: format.dateTime(new Date(f.imported_at), { dateStyle: "medium", timeStyle: "short" }) })}</span>
                  <Button type="button" size="sm" className="min-h-11 sm:min-h-8" disabled={busy !== null} onClick={() => void publish(f.id)}>
                    {busy === f.id && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}{t("import.publish", { count: f.pending })}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <SheetFooter className="border-t border-border sm:flex-row sm:justify-end">
        <Button variant="outline" onClick={onClose}>{tc("close")}</Button>
      </SheetFooter>
    </>
  );
}
