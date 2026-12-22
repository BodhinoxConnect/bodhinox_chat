"use client";

/** Catalogue categories, at most two levels deep. Admins add, rename, move and archive. */

import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { fetchCategories, saveCategory, saveOrder, type ShopCategory } from "./catalogue-api";
import { ListingArtFields, listingArtBody, listingArtValues } from "./listing-art-fields";
import { SortableList } from "./sortable-list";
import { useCatalogueError } from "./catalogue-admin";
import { OptionSelect } from "@/components/ui/option-select";
import { PageLoading } from "@/components/ui/page-loading";

export function CategoriesPanel({ canManage }: { canManage: boolean }) {
  const t = useTranslations("Commerce.catalogue.categories");
  const errorText = useCatalogueError();
  const [items, setItems] = useState<ShopCategory[] | null>(null);
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<ShopCategory | null>(null);

  const load = useCallback(async () => {
    const r = await fetchCategories();
    setItems(r.ok ? r.data : []);
    if (!r.ok) toast.error(errorText(r));
  }, [errorText]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load on mount, as the other dashboard panels do
    void load();
  }, [load]);

  const run = async (call: ReturnType<typeof saveCategory>, success?: string) => {
    setBusy(true);
    const r = await call;
    setBusy(false);
    if (!r.ok) { toast.error(errorText(r)); return false; }
    if (success) toast.success(success);
    await load();
    return true;
  };

  const add = async () => {
    if (!name.trim()) return;
    if (await run(saveCategory(null, { name: name.trim(), parent_id: parent || null }), t("saved"))) { setName(""); setParent(""); }
  };

  if (items === null) return <PageLoading rows={3} />;
  const tops = items.filter((c) => !c.parent_id && !c.archived);
  // Archived ones are listed after, and are not ordered.
  const rest = items.filter((c) => (c.parent_id ? !tops.some((top) => top.id === c.parent_id) : c.archived));
  const row = (c: ShopCategory) => (
    <CategoryRow key={`${c.id}:${c.name}`} category={c} tops={tops} canManage={canManage} busy={busy}
      onSave={(body) => run(saveCategory(c.id, body), t("saved"))} onDetails={() => setEditing(c)} />
  );
  // The new order shows at once; the reload after saving confirms it.
  const reorder = async (ids: string[]) => {
    setItems((all) => all && [...ids.map((id) => all.find((c) => c.id === id)!), ...all.filter((c) => !ids.includes(c.id))]);
    setBusy(true);
    const r = await saveOrder("categories", ids);
    setBusy(false);
    if (!r.ok) toast.error(errorText(r));
    await load();
  };

  return (
    <section className="space-y-4">
      {canManage && (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={t("name")} aria-label={t("name")} className="max-w-xs" />
          <OptionSelect fit
            aria-label={t("parent")}
            value={parent}
            onValueChange={(v) => setParent(v)}
            options={[
              { value: "", label: t("none") },
              ...tops.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
          <Button type="submit" disabled={busy || !name.trim()}><Plus className="h-4 w-4" />{t("add")}</Button>
        </form>
      )}
      {items.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">{t("empty")}</p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <SortableList listId="categories" className="divide-y divide-border" items={tops} nameOf={(c) => c.name} disabled={!canManage || busy}
            onReorder={(ids) => void reorder(ids)} row={row}
            after={(top) => {
              const children = items.filter((c) => c.parent_id === top.id && !c.archived);
              const old = items.filter((c) => c.parent_id === top.id && c.archived);
              return (
                <div className="ps-6">
                  {children.length > 0 && (
                    <SortableList listId={`categories-${top.id}`} className="divide-y divide-border border-t border-border" items={children} nameOf={(c) => c.name}
                      disabled={!canManage || busy} onReorder={(ids) => void reorder(ids)} row={row} />
                  )}
                  {old.map((c) => <div key={c.id} className="flex flex-wrap items-center gap-2 border-t border-border px-2 py-2">{row(c)}</div>)}
                </div>
              );
            }} />
          {rest.length > 0 && (
            <ul className="divide-y divide-border border-t border-border">
              {rest.map((c) => <li key={c.id} className="flex flex-wrap items-center gap-2 px-3 py-2">{row(c)}</li>)}
            </ul>
          )}
        </div>
      )}
      {editing && (
        <CategoryDialog key={editing.id} category={editing} canManage={canManage} onClose={() => setEditing(null)}
          onSave={async (body) => { if (await run(saveCategory(editing.id, body), t("saved"))) setEditing(null); }} busy={busy} />
      )}
    </section>
  );
}

/** The words, picture and search listing shown with a category on the shop. */
function CategoryDialog({ category, canManage, busy, onClose, onSave }: {
  category: ShopCategory; canManage: boolean; busy: boolean; onClose: () => void;
  onSave: (body: Parameters<typeof saveCategory>[1]) => Promise<void>;
}) {
  const t = useTranslations("Commerce.catalogue.categories");
  const tc = useTranslations("Commerce.catalogue.collections");
  const [description, setDescription] = useState(category.description ?? "");
  const [art, setArt] = useState(() => listingArtValues(category));
  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent size="lg" className="w-full gap-0">
        <SheetHeader>
          <SheetTitle className="break-words">{category.name}</SheetTitle>
          <SheetDescription>{t("detailsHint")}</SheetDescription>
        </SheetHeader>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => { e.preventDefault(); void onSave({ description: description.trim() || null, ...listingArtBody(art) }); }}>
          <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
            <div className="space-y-1">
              <Label htmlFor="cat-desc">{tc("descriptionLabel")}</Label>
              <Textarea id="cat-desc" rows={4} maxLength={2000} value={description} readOnly={!canManage} onChange={(e) => setDescription(e.target.value)} />
            </div>
            <ListingArtFields idPrefix="cat" value={art} onChange={setArt} readOnly={!canManage} />
          </div>
          <SheetFooter className="gap-2 border-t border-border sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" onClick={onClose}>{tc("close")}</Button>
            {canManage && <Button type="submit" disabled={busy}>{tc("save")}</Button>}
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

function CategoryRow({ category, tops, canManage, busy, onSave, onDetails }: {
  category: ShopCategory; tops: ShopCategory[]; canManage: boolean; busy: boolean;
  onSave: (body: { name?: string; parent_id?: string | null; archived?: boolean }) => Promise<boolean>;
  onDetails: () => void;
}) {
  const t = useTranslations("Commerce.catalogue.categories");
  const tc = useTranslations("Commerce.catalogue.collections");
  const [name, setName] = useState(category.name);
  return (
    <>
      {canManage ? (
        <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} aria-label={t("name")}
          onBlur={() => { if (name.trim() && name.trim() !== category.name) void onSave({ name: name.trim() }); }}
          className="h-8 max-w-xs bg-muted" />
      ) : (
        <span className="text-sm text-foreground">{category.name}</span>
      )}
      <span className="text-xs text-muted-foreground">{t("products", { count: category.product_count })}</span>
      {category.archived && <Badge variant="outline">{t("archived")}</Badge>}
      <Button size="sm" variant="ghost" className="ms-auto" onClick={onDetails}>{canManage ? tc("edit") : tc("view")}</Button>
      {canManage && (
        <span className="flex flex-wrap items-center gap-2">
          <OptionSelect fit
            aria-label={t("parent")}
            value={category.parent_id ?? ""}
            onValueChange={(v) => void onSave({ parent_id: v || null })}
            disabled={busy}
            options={[
              { value: "", label: t("none") },
              ...tops.filter((top) => top.id !== category.id).map((top) => ({ value: top.id, label: top.name })),
            ]}
          />
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onSave({ archived: !category.archived })}>
            {category.archived ? t("restore") : t("archive")}
          </Button>
        </span>
      )}
    </>
  );
}
