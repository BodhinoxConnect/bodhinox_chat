"use client";

/**
 * One catalogue product on its own page (deep links to /commerce/catalogue/<id>):
 * the same one-page form as the sheet on the catalogue list, with one Save.
 * Going back with unsaved changes asks first.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import { useTranslations } from "next-intl";

import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ProductForm } from "./product-form";

export function ProductEditor({ id }: { id: string }) {
  const t = useTranslations("Commerce.catalogue.editor");
  const tf = useTranslations("Commerce.catalogue.form");
  const router = useRouter();
  const [dirty, setDirty] = useState(false);
  const [asking, setAsking] = useState(false);
  // Phones: the bar's round back button is this page's back link, so it asks too.
  useEffect(() => {
    if (!dirty) return;
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest(".mobile-back")) { e.preventDefault(); setAsking(true); }
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [dirty]);
  return (
    <div className="flex flex-col gap-3" data-support-area="commerce.catalogue.product">
      <Link href="/commerce/catalogue" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground max-lg:hidden"
        onClick={(e) => { if (dirty) { e.preventDefault(); setAsking(true); } }}>
        <ChevronLeft className="h-4 w-4" />{t("back")}
      </Link>
      <div className="flex flex-col rounded-xl border border-border bg-card">
        <ProductForm id={id} onDirtyChange={setDirty} />
      </div>
      <ConfirmDialog open={asking} onOpenChange={setAsking} destructive title={tf("discardTitle")} body={tf("discardBody")}
        confirmLabel={tf("discard")} cancelLabel={tf("keepEditing")} onConfirm={() => { setDirty(false); router.push("/commerce/catalogue"); }} />
    </div>
  );
}
