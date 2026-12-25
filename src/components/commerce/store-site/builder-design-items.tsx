"use client";

/** "Export design" and "Import design" of the builder's "..." menu. An import replaces the draft after asking, and can be undone. */
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { useConfirm } from "@/components/ui/confirm-dialog";
import type { ShopDocument } from "@/lib/commerce/shop-sections";
import { ready, useBuilder } from "./builder-context";
import { DESIGN_FILE_MAX, designFile, readDesignFile } from "./builder-design-file";

/** The parts a draft may be without: named, so an import takes away those the file does not have. */
const NONE: Partial<ShopDocument> = { modules: undefined, pageSections: undefined, customPages: undefined, productPage: undefined, listPage: undefined, designs: undefined, seo: undefined, searchWords: undefined, languages: undefined };

export function useDesignFile() {
  const t = useTranslations("Commerce.storeEditor");
  const confirm = useConfirm();
  const { view, doc, update, select, setPage } = useBuilder();
  const save = () => {
    let text: string;
    try { text = designFile(ready(doc), view.accountId); } catch { toast.error(t("designFile.cannotExport")); return; }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    link.download = `${view.preview.handle}-design.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  };
  const open = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      const read = file.size <= DESIGN_FILE_MAX ? readDesignFile(await file.text(), view.accountId) : null;
      if (!read) { toast.error(t("designFile.bad")); return; }
      if (!(await confirm({ title: t("designFile.replaceTitle"), body: t("designFile.replaceBody"), confirmLabel: t("designFile.replace"), destructive: true }))) return;
      // The kept sections are the owner's own list, not part of the design: they stay.
      const design = { ...read.doc };
      delete design.saved;
      if (!update({ ...NONE, ...design })) return;
      select(null);
      setPage("home");
      toast.success(read.dropped ? t("designFile.doneWithout", { count: read.dropped }) : t("designFile.done"));
    };
    input.click();
  };
  return { save, open };
}
