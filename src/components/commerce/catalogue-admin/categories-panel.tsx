"use client";

/** Catalogue categories, at most two levels deep. Admins add, rename, move and archive. */

import { useCallback, useEffect, useState } from "react";
import { Plus, Tag } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { fetchCategories, saveCategory, saveOrder, type ShopCategory } from "./catalogue-api";
import { ListingArtFields, listingArtBody, listingArtValues } from "./listing-art-fields";
import { SortableList } from "./sortable-list";
import { useCatalogueError, type CatalogueHead } from "./catalogue-admin";
import { EmptyState } from "@/components/ui/empty-state";
import { FormRow, FormRows } from "@/components/ui/form-rows";
import { InlineError } from "@/components/ui/inline-error";
import { OptionSelect } from "@/components/ui/option-select";
import { PageLoading } from "@/components/ui/page-loading";

export function CategoriesPanel({ canManage, head }: { canManage: boolean; head: CatalogueHead }) {
  const t = useTranslations("Commerce.catalogue.categories");
  const errorText = useCatalogueError();
  const [items, setItems] = useState<ShopCategory[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<ShopCategory | "new" | null>(null);

  const load = useCallback(async () => {
    const r = await fetchCategories();
    setFailed(!r.ok);
    setItems((prev) => (r.ok ? r.data : prev ?? []));
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount, as the other dashboard panels do
    void load();
  }, [load]);

  const save = async (id: string | null, body: Parameters<typeof saveCategory>[1]) => {
    setBusy(true);
    const r = await saveCategory(id, body);
    setBusy(false);
    if (!r.ok) { toast.error(errorText(r)); return; }
    toast.success(t("saved"));
    setEditing(null);
    await load();
  };
  // The new order shows at once; the reload after saving confirms it.
  const reorder = async (ids: string[]) => {
    setItems((all) => all && [...ids.map((id) => all.find((c) => c.id === id)!), ...all.filter((c) => !ids.includes(c.id))]);
    setBusy(true);
    const r = await saveOrder("categories", ids);
    setBusy(false);
    if (!r.ok) toast.error(errorText(r));
    await load();
  };

  const add = canManage ? <Button className="min-h-11 sm:min-h-9" onClick={() => setEditing("new")}><Plus className="h-4 w-4" /> {t("add")}</Button> : undefined;
  const tops = items?.filter((c) => !c.parent_id && !c.archived) ?? [];
  // Archived ones are listed after, and are not ordered.
  const rest = items?.filter((c) => (c.parent_id ? !tops.some((top) => top.id === c.parent_id) : c.archived)) ?? [];
  const row = (c: ShopCategory) => (
    <button type="button" onClick={() => setEditing(c)}
      className="flex min-h-9 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 text-start text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary max-sm:min-h-11">
      <span className="flex min-w-0 flex-1 items-center gap-x-3 max-sm:flex-col max-sm:items-start">
        <span className="max-w-full min-w-0 truncate font-medium text-foreground sm:flex-1">{c.name}</span>
        {c.archived && <span className="text-xs text-muted-foreground">{t("archived")}</span>}
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{t("products", { count: c.product_count })}</span>
      </span>
    </button>
  );

  return (
    <section className="space-y-4">
      {head({ primaryAction: add })}
      {items === null ? <PageLoading rows={3} /> : failed && items.length === 0 ? (
        <InlineError message={t("loadError")} onRetry={() => void load()} />
      ) : items.length === 0 ? (
        <EmptyState icon={Tag} title={t("empty")} />
      ) : (
        <div className="overflow-hidden rounded-2xl border border-border bg-card">
          <SortableList listId="categories" className="divide-y divide-separator" items={tops} nameOf={(c) => c.name} disabled={!canManage || busy}
            onReorder={(ids) => void reorder(ids)} row={row}
            after={(top) => {
              const children = items.filter((c) => c.parent_id === top.id && !c.archived);
              const old = items.filter((c) => c.parent_id === top.id && c.archived);
              return (
                <div className="ps-8 max-sm:ps-4">
                  {children.length > 0 && (
                    <SortableList listId={`categories-${top.id}`} className="divide-y divide-separator border-t border-separator" items={children} nameOf={(c) => c.name}
                      disabled={!canManage || busy} onReorder={(ids) => void reorder(ids)} row={row} />
                  )}
                  {old.map((c) => <div key={c.id} className="flex border-t border-separator px-2 py-2">{row(c)}</div>)}
                </div>
              );
            }} />
          {rest.length > 0 && (
            <ul className="divide-y divide-separator border-t border-separator">
              {rest.map((c) => <li key={c.id} className="flex px-2 py-2">{row(c)}</li>)}
            </ul>
          )}
        </div>
      )}
      {editing && (
        <CategoryDialog key={editing === "new" ? "new" : editing.id} category={editing === "new" ? null : editing} tops={tops}
          canManage={canManage} busy={busy} onClose={() => setEditing(null)} onSave={(body) => save(editing === "new" ? null : editing.id, body)} />
      )}
    </section>
  );
}

/** Everything about one category: its name, its place, and what the shop shows with it. */
function CategoryDialog({ category, tops, canManage, busy, onClose, onSave }: {
  category: ShopCategory | null; tops: ShopCategory[]; canManage: boolean; busy: boolean; onClose: () => void;
  onSave: (body: Parameters<typeof saveCategory>[1]) => Promise<void>;
}) {
  const t = useTranslations("Commerce.catalogue.categories");
  const tc = useTranslations("Commerce.catalogue.collections");
  const [name, setName] = useState(category?.name ?? "");
  const [parent, setParent] = useState(category?.parent_id ?? "");
  const [description, setDescription] = useState(category?.description ?? "");
  const [art, setArt] = useState(() => listingArtValues(category));
  const submit = () => onSave({
    ...(name.trim() !== category?.name ? { name: name.trim() } : {}),
    ...((parent || null) !== (category?.parent_id ?? null) || !category ? { parent_id: parent || null } : {}),
    description: description.trim() || null, ...listingArtBody(art),
  });
  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent size="lg" className="w-full gap-0">
        <SheetHeader>
          <SheetTitle className="break-words">{category?.name ?? t("add")}</SheetTitle>
        </SheetHeader>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void submit(); }}>
          <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
            <FormRows>
              <FormRow label={tc("name")} htmlFor="cat-name">
                <Input id="cat-name" value={name} maxLength={80} readOnly={!canManage} className="w-60 max-w-full border-transparent bg-card" onChange={(e) => setName(e.target.value)} />
              </FormRow>
              <FormRow label={t("parent")}>
                <OptionSelect fit aria-label={t("parent")} value={parent} onValueChange={setParent} disabled={!canManage}
                  options={[{ value: "", label: t("none") }, ...tops.filter((top) => top.id !== category?.id).map((top) => ({ value: top.id, label: top.name }))]} />
              </FormRow>
            </FormRows>
            <div className="space-y-1">
              <Label htmlFor="cat-desc">{tc("descriptionLabel")}</Label>
              <Textarea id="cat-desc" rows={3} maxLength={2000} value={description} readOnly={!canManage} onChange={(e) => setDescription(e.target.value)} />
            </div>
            <ListingArtFields idPrefix="cat" value={art} onChange={setArt} readOnly={!canManage} />
          </div>
          <SheetFooter className="gap-2 border-t border-border sm:flex-row">
            {canManage && category && (
              <Button type="button" variant="ghost" className="sm:me-auto" disabled={busy} onClick={() => void onSave({ archived: !category.archived })}>
                {category.archived ? t("restore") : t("archive")}
              </Button>
            )}
            <Button type="button" variant="outline" className="sm:ms-auto" onClick={onClose}>{canManage ? tc("cancel") : tc("close")}</Button>
            {canManage && <Button type="submit" disabled={busy || !name.trim()}>{tc("save")}</Button>}
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
