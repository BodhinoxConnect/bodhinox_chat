"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { ClipboardList, Copy, Loader2, MoreHorizontal, Pencil, Plus, Search, Trash2 } from "lucide-react";

import { useCan } from "@/hooks/use-can";
import { Button } from "@/components/ui/button";
import { GatedButton } from "@/components/ui/gated-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { GroupedList } from "@/components/ui/grouped-list";
import { PageLoading } from "@/components/ui/page-loading";
import { InlineError } from "@/components/ui/inline-error";
import { OptionSelect } from "@/components/ui/option-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { FormStatusBadge } from "@/components/forms/form-status-badge";
import { CampaignEmpty, SearchField } from "@/components/broadcasts/campaign-ui";
import { PageHeader } from "@/components/ui/page-header";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  createForm,
  deleteForm,
  duplicateForm,
  listForms,
  type FormListItem,
} from "@/components/forms/form-api";
import { singleFlight } from "@/components/forms/form-editing";
import { FORM_CATEGORIES, type FormCategory } from "@/lib/whatsapp/forms/types";
import { webFormsUiEnabled } from "@/lib/web-forms/config";

/**
 * WhatsApp Forms list. Every member can browse forms and their responses;
 * creating, duplicating and deleting is for admins (the API and RLS enforce
 * the same rule).
 */
export default function FormsPage() {
  const router = useRouter();
  const t = useTranslations("Forms.list");
  const tc = useTranslations("Campaigns");
  // The page is named after its own tab (Forms), not the section (Campaigns).
  const tSection = useTranslations("Sidebar");
  const tCat = useTranslations("Forms.categories");
  const tGate = useTranslations("GatedButton");
  const format = useFormatter();
  const canManage = useCan("edit-settings");

  const [forms, setForms] = useState<FormListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [category, setCategory] = useState<FormCategory>("LEAD_GENERATION");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const confirm = useConfirm();
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const visible = term ? forms.filter((f) => f.name.toLowerCase().includes(term)) : forms;
  const published = forms.filter((f) => f.status === "published").length;

  const [loadFailed, setLoadFailed] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadFailed(false);
    listForms()
      .then((rows) => !cancelled && setForms(rows))
      .catch(() => !cancelled && setLoadFailed(true))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [retryToken]);

  // A double Enter fires twice before `creating` disables anything; the
  // second POST would hit the unique name and flash a false "name taken".
  const [createOnce] = useState(() => singleFlight((run: () => Promise<void>) => run()));

  function handleCreate() {
    return createOnce(createNow);
  }

  async function createNow() {
    if (!name.trim()) return;
    setCreating(true);
    setCreateError(null);
    try {
      const result = await createForm({ name: name.trim(), category });
      if (!result.ok) {
        setCreateError(result.errors[0]?.message ?? result.error ?? t("createError"));
        return;
      }
      setCreateOpen(false);
      router.push(`/forms/${result.form.id}`);
    } catch {
      setCreateError(t("createError"));
    } finally {
      setCreating(false);
    }
  }

  async function handleDuplicate(form: FormListItem) {
    setBusyId(form.id);
    try {
      const result = await duplicateForm(form.id);
      if (!result.ok) throw new Error(result.error ?? t("duplicateError"));
      toast.success(t("duplicateSuccess", { name: result.form.name }));
      router.push(`/forms/${result.form.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("duplicateError"));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(target: FormListItem) {
    const yes = await confirm({
      title: t("deleteTitle"),
      body: t("deleteDesc", { name: target.name }),
      confirmLabel: t("deleteConfirm"),
      destructive: true,
    });
    if (!yes) return;
    setBusyId(target.id);
    try {
      if (!(await deleteForm(target.id))) throw new Error();
      setForms((prev) => prev.filter((f) => f.id !== target.id));
      toast.success(t("deleteSuccess"));
    } catch {
      toast.error(t("deleteError"));
    } finally {
      setBusyId(null);
    }
  }

  function openCreate() {
    setName("");
    setCategory("LEAD_GENERATION");
    setCreateError(null);
    setCreateOpen(true);
  }

  const header = (
    <PageHeader
      className="mb-0"
      title={tSection("forms")}
      subtitle={tc("blurbs.forms")}
      primaryAction={
        <GatedButton canAct={canManage} gateReason={tGate("reasons.manageForms")} onClick={openCreate} className="h-9 px-4">
          <Plus className="h-4 w-4" />
          {t("newForm")}
        </GatedButton>
      }
      // v2.4-f: web forms (NEXT_PUBLIC_WEB_FORMS_ENABLED, off by default) sit in the header's ⋮ menu.
      moreActions={webFormsUiEnabled() ? [{ label: t("webForms"), href: "/forms/web" }] : undefined}
    />
  );

  if (loading) {
    // The page's own shape while it loads: its header, then list rows.
    return (
      <div className="space-y-6">
        {header}
        <PageLoading />
      </div>
    );
  }

  if (loadFailed) {
    return (
      <InlineError
        message={t("loadError")}
        onRetry={() => {
          setLoading(true);
          setRetryToken((n) => n + 1);
        }}
      />
    );
  }

  return (
    <div data-support-area="forms.list" className="space-y-6">
      {header}

      {forms.length > 0 && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-muted-foreground">{tc("forms.summary", { count: forms.length, published })}</p>
          <SearchField ariaLabel={tc("forms.search")} placeholder={tc("forms.search")} value={query} onChange={setQuery} />
        </div>
      )}

      {forms.length === 0 ? (
        <EmptyState
          icon={ClipboardList}
          title={t("emptyTitle")}
          body={t("emptyDesc")}
          action={
            <GatedButton canAct={canManage} gateReason={tGate("reasons.manageForms")} onClick={openCreate} variant="outline">
              <Plus className="h-4 w-4" />
              {t("createFirst")}
            </GatedButton>
          }
        />
      ) : visible.length === 0 ? (
        <CampaignEmpty
          icon={Search}
          title={tc("forms.noMatches")}
          description={tc("noMatchesHint")}
          action={<Button variant="outline" onClick={() => setQuery("")}>{tc("clearFilters")}</Button>}
        />
      ) : (
        <GroupedList>
          <Table data-support-area="forms.list.table">
            <TableHeader className="bg-muted">
              <TableRow className="border-border hover:bg-transparent">
                <TableHead className="h-9 px-4 text-xs font-semibold text-muted-foreground">{t("colName")}</TableHead>
                <TableHead className="hidden h-9 px-3 text-xs font-semibold text-muted-foreground md:table-cell">{t("colCategory")}</TableHead>
                <TableHead className="hidden h-9 px-3 text-xs font-semibold text-muted-foreground sm:table-cell">{t("colStatus")}</TableHead>
                <TableHead className="hidden h-9 px-3 text-right text-xs font-semibold text-muted-foreground sm:table-cell">{t("colResponses")}</TableHead>
                <TableHead className="hidden h-9 px-3 text-xs font-semibold text-muted-foreground lg:table-cell">{t("colUpdated")}</TableHead>
                <TableHead className="h-9 px-3 pr-4 text-right">
                  <span className="sr-only">{t("colActions")}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((form) => (
                <TableRow key={form.id} className="border-border/70 transition-colors duration-150 hover:bg-muted/60">
                  {/* On a phone the name takes the room left by the hidden columns, with the status under it. */}
                  <TableCell className="w-full max-w-0 px-4 py-3 sm:w-auto sm:max-w-[18rem]">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-primary/10 text-primary" aria-hidden>
                        <ClipboardList className="size-[18px]" />
                      </span>
                      <div className="flex min-w-0 flex-col items-start gap-1">
                        <button
                          type="button"
                          title={form.name}
                          onClick={() => router.push(`/forms/${form.id}`)}
                          className="max-w-full truncate text-left font-semibold text-foreground transition-colors duration-150 hover:text-primary"
                        >
                          {form.name}
                        </button>
                        <span className="sm:hidden">
                          <FormStatusBadge status={form.status} />
                        </span>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="hidden px-3 text-muted-foreground md:table-cell">{tCat(form.category)}</TableCell>
                  <TableCell className="hidden px-3 sm:table-cell">
                    <FormStatusBadge status={form.status} />
                  </TableCell>
                  <TableCell className="hidden px-3 text-right font-semibold tabular-nums sm:table-cell">
                    {form.response_count ?? 0}
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap px-3 text-muted-foreground lg:table-cell">
                    {format.dateTime(new Date(form.updated_at), { dateStyle: "medium" })}
                  </TableCell>
                  <TableCell className="px-3 pr-4">
                    {/* One "..." per row instead of a row of small buttons. */}
                    <div className="flex justify-end">
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={tc("actions.moreFor", { name: form.name })}
                              disabled={busyId === form.id}
                            />
                          }
                        >
                          {busyId === form.id ? <Loader2 className="animate-spin" /> : <MoreHorizontal />}
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-52">
                          <DropdownMenuItem onClick={() => router.push(`/forms/${form.id}`)}>
                            <Pencil />
                            {t("open")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={!canManage}
                            title={canManage ? undefined : tGate("reasons.manageForms")}
                            onClick={() => void handleDuplicate(form)}
                          >
                            <Copy />
                            {t("duplicate")}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={!canManage}
                            title={canManage ? undefined : tGate("reasons.manageForms")}
                            onClick={() => void handleDelete(form)}
                          >
                            <Trash2 />
                            {t("delete")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </GroupedList>
      )}

      <Sheet open={createOpen} onOpenChange={setCreateOpen}>
        <SheetContent data-support-area="forms.list.create" side="right" size="md" className="w-full overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{t("createTitle")}</SheetTitle>
            <SheetDescription>{t("createDesc")}</SheetDescription>
          </SheetHeader>
          <div className="space-y-4 px-4">
            <div className="space-y-1.5">
              <Label htmlFor="form-create-name">{t("nameLabel")}</Label>
              <Input
                id="form-create-name"
                value={name}
                maxLength={200}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("namePlaceholder")}
                className="bg-muted"
                readOnly={creating}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !creating) void handleCreate();
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="form-create-category">{t("categoryLabel")}</Label>
              <OptionSelect
                id="form-create-category"
                className="h-9"
                value={category}
                onValueChange={(value) => setCategory(value as FormCategory)}
                options={FORM_CATEGORIES.map((c) => ({ value: c, label: tCat(c) }))}
              />
              <p className="text-xs text-muted-foreground">{t("categoryHint")}</p>
            </div>
            {createError && <p role="alert" className="text-sm text-destructive">{createError}</p>}
          </div>
          <SheetFooter className="sm:flex-row sm:justify-end">
            <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={creating}>
              {t("cancel")}
            </Button>
            <Button onClick={handleCreate} disabled={!name.trim() || creating}>
              {creating && <Loader2 className="h-4 w-4 animate-spin" />}
              {t("create")}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

    </div>
  );
}
