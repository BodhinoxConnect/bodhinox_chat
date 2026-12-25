"use client";

// v2.4-f: web forms list (/forms/web). Members browse; admins create, copy links and delete
// (the API and RLS enforce the same rule). The API answers 404 while WEB_FORMS_ENABLED is off.

import { cn } from "@/lib/utils";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { ChevronLeft, Copy, Globe, Inbox, Loader2, Plus, Trash2 } from "lucide-react";

import { useCan } from "@/hooks/use-can";
import { Button, buttonVariants } from "@/components/ui/button";
import { GatedButton } from "@/components/ui/gated-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { GroupedList } from "@/components/ui/grouped-list";
import { PageLoading } from "@/components/ui/page-loading";
import { InlineError } from "@/components/ui/inline-error";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageHeader } from "@/components/ui/page-header";
import { WebFormStatusBadge } from "@/components/web-forms/web-form-builder";
import { AnswerRetention } from "@/components/web-forms/answer-retention";
import { createWebForm, deleteWebForm, listWebForms, type WebFormSummary } from "@/components/web-forms/web-form-api";

export default function WebFormsPage() {
  const router = useRouter();
  const t = useTranslations("WebForms.list");
  const tb = useTranslations("WebForms.builder");
  const tGate = useTranslations("GatedButton");
  const format = useFormatter();
  const canManage = useCan("edit-settings");
  const confirm = useConfirm();

  const [forms, setForms] = useState<WebFormSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listWebForms()
      .then((rows) => { if (!cancelled) { setForms(rows); setLoadFailed(false); } })
      .catch(() => !cancelled && setLoadFailed(true))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [retry]);

  async function create() {
    if (!name.trim() || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const result = await createWebForm(name.trim());
      if (!result.ok) {
        setCreateError(result.code === "limit" ? t("limit") : t("createError"));
        return;
      }
      setCreateOpen(false);
      router.push(`/forms/web/${result.form.id}`);
    } catch {
      setCreateError(t("createError"));
    } finally {
      setCreating(false);
    }
  }

  async function copyLink(form: WebFormSummary) {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/f/${form.public_key}`);
      toast.success(t("linkCopied"));
    } catch {
      toast.error(t("copyError"));
    }
  }

  async function remove(form: WebFormSummary) {
    const yes = await confirm({ title: t("deleteTitle"), body: t("deleteDesc", { name: form.name }), confirmLabel: t("deleteConfirm"), destructive: true });
    if (!yes) return;
    setBusyId(form.id);
    try {
      if (!(await deleteWebForm(form.id))) throw new Error();
      setForms((prev) => prev.filter((f) => f.id !== form.id));
      toast.success(t("deleteSuccess"));
    } catch {
      toast.error(t("deleteError"));
    } finally {
      setBusyId(null);
    }
  }

  if (loading) return <PageLoading />;
  if (loadFailed) return <InlineError message={t("loadError")} onRetry={() => { setLoading(true); setRetry((n) => n + 1); }} />;

  const openCreate = () => { setName(""); setCreateError(null); setCreateOpen(true); };
  const newButton = (
    <GatedButton canAct={canManage} gateReason={tGate("reasons.manageForms")} onClick={openCreate} className="h-9 px-4">
      <Plus className="h-4 w-4" />
      {t("newForm")}
    </GatedButton>
  );

  return (
    <div data-support-area="webforms.list" className="space-y-6">
      <Link href="/forms" className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "max-lg:hidden")}>
        <ChevronLeft className="h-4 w-4" />
        {t("back")}
      </Link>
      <PageHeader title={t("title")} subtitle={t("description")} primaryAction={newButton} />

      {forms.length === 0 ? (
        <EmptyState icon={Globe} title={t("emptyTitle")} body={t("emptyDesc")} action={newButton} />
      ) : (
        <GroupedList>
          <Table>
            <TableHeader className="bg-muted">
              <TableRow className="border-border hover:bg-transparent">
                <TableHead className="h-9 px-4 text-xs font-semibold text-muted-foreground">{t("colName")}</TableHead>
                <TableHead className="h-9 px-3 text-xs font-semibold text-muted-foreground max-sm:hidden">{t("colStatus")}</TableHead>
                <TableHead className="hidden h-9 px-3 text-right text-xs font-semibold text-muted-foreground sm:table-cell">{t("colFinished")}</TableHead>
                <TableHead className="hidden h-9 px-3 text-right text-xs font-semibold text-muted-foreground sm:table-cell">{t("colOpen")}</TableHead>
                <TableHead className="hidden h-9 px-3 text-xs font-semibold text-muted-foreground lg:table-cell">{t("colUpdated")}</TableHead>
                <TableHead className="h-9 px-3 pr-4 text-right"><span className="sr-only">{t("colActions")}</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {forms.map((form) => (
                <TableRow key={form.id} className="border-border/70 hover:bg-muted/60">
                  <TableCell className="max-w-[18rem] px-4 py-3 max-sm:whitespace-normal">
                    <button type="button" onClick={() => router.push(`/forms/web/${form.id}`)}
                      className="min-w-0 truncate text-left font-semibold text-foreground hover:text-primary max-sm:break-words max-sm:whitespace-normal">
                      {form.name}
                    </button>
                    {/* Phones: the status sits under the name, so the row's buttons stay on screen. */}
                    <span className="mt-1 block sm:hidden"><WebFormStatusBadge status={form.status} /></span>
                  </TableCell>
                  <TableCell className="px-3 max-sm:hidden"><WebFormStatusBadge status={form.status} /></TableCell>
                  <TableCell className="hidden px-3 text-right tabular-nums sm:table-cell">{form.finished_count}</TableCell>
                  <TableCell className="hidden px-3 text-right tabular-nums sm:table-cell">{form.open_count}</TableCell>
                  <TableCell className="hidden whitespace-nowrap px-3 text-muted-foreground lg:table-cell">
                    {format.dateTime(new Date(form.updated_at), { dateStyle: "medium" })}
                  </TableCell>
                  <TableCell className="px-3 pr-4 text-right">
                    <div className="flex justify-end gap-1">
                      <Link href={`/forms/web/${form.id}?tab=responses`} aria-label={tb("tabResponses")} title={tb("tabResponses")}
                        className={buttonVariants({ variant: "ghost", size: "icon-sm" })}>
                        <Inbox />
                      </Link>
                      <Button variant="ghost" size="icon-sm" aria-label={t("copyLink")} onClick={() => void copyLink(form)}>
                        <Copy />
                      </Button>
                      {canManage && (
                        <Button variant="ghost" size="icon-sm" aria-label={t("delete")} disabled={busyId === form.id}
                          onClick={() => void remove(form)}>
                          {busyId === form.id ? <Loader2 className="animate-spin" /> : <Trash2 />}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </GroupedList>
      )}

      <AnswerRetention canManage={canManage} />

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("createTitle")}</DialogTitle>
            <DialogDescription>{t("createDesc")}</DialogDescription>
          </DialogHeader>
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void create(); }}>
            <Label htmlFor="web-form-name">{t("nameLabel")}</Label>
            <Input id="web-form-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} autoFocus />
            {createError && <p role="alert" className="text-xs text-destructive">{createError}</p>}
          </form>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>{t("cancel")}</Button>
            <Button onClick={() => void create()} disabled={creating || !name.trim()}>
              {creating && <Loader2 className="h-4 w-4 animate-spin" />}
              {t("create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
