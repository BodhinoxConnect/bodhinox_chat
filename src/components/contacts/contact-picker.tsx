"use client";

/**
 * Picks one contact in place (lead window, new order, counter sale): a search with its matches under it, then the
 * chosen person as one row with Change. One control, never a search box plus a separate menu.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { searchContacts, type ContactOption } from "@/lib/contacts/contact-search";
import { cn } from "@/lib/utils";

/** Rows in sight; typing narrows them. */
const SHOWN = 5;

export function ContactPicker({ value, onChange, readOnly, invalid, id, className, children }: {
  value: ContactOption | null;
  onChange: (contact: ContactOption) => void;
  readOnly?: boolean;
  invalid?: boolean;
  /** The search box's id, for a label. */
  id?: string;
  className?: string;
  /** Buttons for the chosen contact (Chat, Contact). */
  children?: ReactNode;
}) {
  const t = useTranslations("ContactPicker");
  const [changing, setChanging] = useState(false);
  const [term, setTerm] = useState("");
  const [found, setFound] = useState<ContactOption[] | null>(null);
  const change = useRef<HTMLButtonElement>(null);
  const picking = !readOnly && (!value || changing);

  // The search waits 300ms after typing.
  useEffect(() => {
    if (!picking) return;
    let live = true;
    const timer = setTimeout(() => {
      searchContacts(term, SHOWN)
        .then((rows) => { if (live) setFound(rows); })
        .catch(() => { if (live) toast.error(t("failed")); });
    }, term ? 300 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [picking, term, t]);

  const close = () => {
    setChanging(false);
    setTerm("");
    requestAnimationFrame(() => change.current?.focus());
  };
  const face = (c: ContactOption) => (
    <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-foreground/[0.07] text-sm font-semibold text-foreground">
      {(c.name || c.phone || "?").charAt(0).toUpperCase()}
    </span>
  );
  const words = (c: ContactOption) => (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm font-medium text-foreground">{c.name || c.phone}</span>
      {c.name && c.phone && <span className="block truncate text-xs text-muted-foreground tabular-nums">{c.phone}</span>}
    </span>
  );

  return (
    <div className={cn("overflow-hidden rounded-2xl bg-muted/60", invalid && "ring-1 ring-destructive/50", className)} data-testid="contact-picker">
      {value && !picking && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
          {face(value)}
          <span className="flex min-w-32 flex-1">{words(value)}</span>
          <span className="flex flex-wrap items-center gap-1.5">
            {children}
            {!readOnly && <Button ref={change} type="button" variant="ghost" size="sm" onClick={() => setChanging(true)}>{t("change")}</Button>}
          </span>
        </div>
      )}
      {!value && readOnly && <p className="p-3 text-sm text-muted-foreground">{t("none")}</p>}
      {picking && (
        <>
          <div className="flex items-center gap-1.5 p-1.5">
            <div className="relative min-w-0 flex-1">
              <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input id={id} type="search" autoFocus={changing} value={term} maxLength={80} onChange={(e) => setTerm(e.target.value)}
                onKeyDown={(e) => {
                  // Enter picks the first match instead of sending the form; Escape gives up the change, not the window.
                  if (e.key === "Enter") { e.preventDefault(); if (found?.[0]) { onChange(found[0]); close(); } }
                  if (e.key === "Escape" && changing) { e.stopPropagation(); close(); }
                }}
                placeholder={t("search")} aria-label={t("search")} aria-invalid={invalid || undefined}
                className="h-9 rounded-xl border-transparent bg-card ps-9 text-[13px] text-foreground" />
            </div>
            {changing && <Button type="button" variant="ghost" size="sm" onClick={close}>{t("cancel")}</Button>}
          </div>
          {!found && (
            <div aria-hidden className="px-1.5 pb-1.5">
              {[0, 1, 2].map((n) => (
                <div key={n} className="flex min-h-11 items-center gap-3 px-2 py-1">
                  <span className="size-9 shrink-0 rounded-full bg-foreground/[0.07]" />
                  <span className="h-3 w-32 rounded-full bg-foreground/[0.07]" />
                </div>
              ))}
            </div>
          )}
          {found && found.length === 0 && <p className="px-4 pt-1 pb-3 text-[13px] text-muted-foreground">{t("noMatch")}</p>}
          {found && found.length > 0 && (
            <ul aria-label={t("results")} className="px-1.5 pb-1.5">
              {found.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => { onChange(c); close(); }}
                    className="flex min-h-11 w-full items-center gap-3 rounded-xl px-2 py-1 text-start outline-none transition-colors duration-150 hover:bg-card focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                    {face(c)}{words(c)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
