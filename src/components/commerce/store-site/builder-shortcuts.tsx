"use client";

/** The window that lists the builder's keyboard shortcuts, opened with "?" or from the "..." menu. */
import { useTranslations } from "next-intl";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { keyText, shortcutGroups } from "./builder-keys";

export const Kbd = ({ children }: { children: string }) => <kbd dir="ltr" className="rounded-md border border-border bg-muted px-1.5 py-0.5 font-sans text-xs">{children}</kbd>;

export function ShortcutsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations("Commerce.storeEditor.shortcuts");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-md">
        <DialogHeader><DialogTitle>{t("title")}</DialogTitle></DialogHeader>
        <div tabIndex={0} data-skip-first-focus="" className="min-h-0 space-y-4 overflow-y-auto rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {shortcutGroups().map((group) => (
            <section key={group.id}>
              <h3 className="pb-1.5 text-xs font-medium text-muted-foreground">{t(`groups.${group.id}`)}</h3>
              <dl className="divide-y divide-border">
                {group.rows.map((row) => (
                  <div key={row.label} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5 text-[13px]">
                    <dt className="min-w-0">{t(`rows.${row.label}`)}</dt>
                    <dd className="ms-auto flex flex-wrap justify-end gap-1">{row.keys.map((keys) => <Kbd key={keys}>{keyText(keys)}</Kbd>)}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
