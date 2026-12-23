"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import Link from "next/link";
import { Check, ChevronRight, ClipboardList, Copy, Inbox, Loader2, MoreHorizontal, Pencil, PencilLine, Plus, Search, Trash2, TriangleAlert, X, type LucideIcon } from "lucide-react";

import { useCan } from "@/hooks/use-can";
import { Button } from "@/components/ui/button";
import { GatedButton } from "@/components/ui/gated-button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { GroupedList, GroupedListField, groupedInput, groupedSelect } from "@/components/ui/grouped-list";
import { PageLoading } from "@/components/ui/page-loading";
import { InlineError } from "@/components/ui/inline-error";
import { OptionSelect } from "@/components/ui/option-select";
import { cn } from "@/lib/utils";
import { CampaignEmpty, PILL_TONES, SearchField, type PillTone } from "@/components/broadcasts/campaign-ui";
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
import { FORM_CATEGORIES, type FormCategory, type FormStatus } from "@/lib/whatsapp/forms/types";
import { webFormsUiEnabled } from "@/lib/web-forms/config";

/** Each form's icon says where it stands; the line under its name says it in words. */
const STATUS_LOOK: Record<FormStatus, { icon: LucideIcon; tone: PillTone }> = {
  draft: { icon: PencilLine, tone: "neutral" },
  published: { icon: Check, tone: "ok" },
  deprecated: { icon: X, tone: "neutral" },
  blocked: { icon: TriangleAlert, tone: "bad" },
  throttled: { icon: TriangleAlert, tone: "warn" },
  error: { icon: TriangleAlert, tone: "bad" },
};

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
  const tStatus = useTranslations("Forms.status");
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
      className="mb-0!"
      title={tSection("forms")}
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
      <div className="flex flex-col gap-6">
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
    <div data-support-area="forms.list" className="flex flex-col gap-6">
      {header}

      {forms.length > 0 && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[15px] font-semibold text-foreground">{tc("forms.summary", { count: forms.length, published })}</p>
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
          {/* The columns are named once, above the rows (as in Campaigns). */}
          <div aria-hidden className="border-separator text-muted-foreground hidden items-center gap-3 border-b px-4 py-2 text-xs font-medium sm:flex">
            <span className="min-w-0 flex-1 truncate">{t("colName")}</span>
            <span className="w-24 shrink-0 text-end">{t("colResponses")}</span>
            <span className="w-14 shrink-0" />
          </div>
          <ul data-support-area="forms.list.table" aria-label={tSection("forms")}>
            {visible.map((form) => {
              const { icon: StatusIcon, tone } = STATUS_LOOK[form.status];
              return (
                <li
                  key={form.id}
                  className="before:bg-separator relative flex cursor-pointer items-center gap-3 px-4 py-3 transition-colors duration-150 before:absolute before:start-16 before:end-0 before:top-0 before:h-px first:before:hidden hover:bg-foreground/[0.04]"
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest('a,button,[role="menu"]')) return;
                    router.push(`/forms/${form.id}`);
                  }}
                >
                  <span aria-hidden className={cn("grid size-9 shrink-0 place-items-center rounded-full", PILL_TONES[tone])}>
                    <StatusIcon className="size-4" />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col leading-snug">
                    <Link
                      href={`/forms/${form.id}`}
                      className="rounded-sm text-[15px] font-medium text-foreground outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring max-sm:line-clamp-2 sm:-my-1 sm:truncate sm:py-1"
                    >
                      {form.name}
                    </Link>
                    <span className="mt-0.5 truncate text-[13px] text-muted-foreground">
                      {[tStatus(form.status), tCat(form.category), format.dateTime(new Date(form.updated_at), { dateStyle: "medium" })].join(" · ")}
                    </span>
                  </div>
                  <span className="hidden w-24 shrink-0 text-end sm:block">
                    <Link href={`/forms/${form.id}?tab=responses`} title={t("colResponses")}
                      className={cn("inline-flex h-8 min-w-8 items-center justify-center rounded-full px-2.5 text-[15px] tabular-nums outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring", form.response_count ? "bg-primary/10 font-medium text-primary hover:bg-primary/20" : "text-muted-foreground hover:bg-foreground/[0.06]")}>
                      <span className="sr-only">{t("colResponses")} </span>
                      {form.response_count ?? 0}
                    </Link>
                  </span>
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
                      <DropdownMenuItem onClick={() => router.push(`/forms/${form.id}?tab=responses`)}>
                        <Inbox />
                        {t("colResponses")}
                        <span className="ms-auto text-xs tabular-nums text-muted-foreground">{form.response_count ?? 0}</span>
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
                  <ChevronRight aria-hidden className="hidden size-4 shrink-0 text-muted-foreground/60 sm:block rtl:-scale-x-100" />
                </li>
              );
            })}
          </ul>
        </GroupedList>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent data-support-area="forms.list.create" className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
          <DialogHeader className="px-4 pt-4 pb-3">
            <DialogTitle>{t("createTitle")}</DialogTitle>
            <DialogDescription>{t("createDesc")}</DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => { e.preventDefault(); if (name.trim() && !creating) void handleCreate(); }} className="flex min-h-0 flex-col">
            <div className="slim-scroll min-h-0 flex-1 overflow-y-auto border-y border-separator bg-muted/40 px-4 py-4">
              <GroupedList footer={t("categoryHint")}>
                <GroupedListField htmlFor="form-create-name" label={t("nameLabel")}>
                  <Input id="form-create-name" value={name} maxLength={200} autoComplete="off" onChange={(e) => setName(e.target.value)} placeholder={t("namePlaceholder")} className={groupedInput} readOnly={creating} />
                </GroupedListField>
                <GroupedListField htmlFor="form-create-category" label={t("categoryLabel")}>
                  <OptionSelect id="form-create-category" className={groupedSelect} value={category} onValueChange={(value) => setCategory(value as FormCategory)}
                    options={FORM_CATEGORIES.map((c) => ({ value: c, label: tCat(c) }))} />
                </GroupedListField>
              </GroupedList>
              {createError && <p role="alert" className="mt-3 px-4 text-sm text-destructive">{createError}</p>}
            </div>
            <DialogFooter className="m-0 border-t-0 bg-transparent">
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
                {t("cancel")}
              </Button>
              <Button type="submit" disabled={!name.trim() || creating}>
                {creating && <Loader2 className="h-4 w-4 animate-spin" />}
                {t("create")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

    </div>
  );
}
