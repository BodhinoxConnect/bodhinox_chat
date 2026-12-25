"use client";

/** The chosen contact as one row (name, number, Change and the caller's buttons); before that, and on Change, the shared contact search. */

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { ContactPicker, type PickedContact } from "@/components/ui/contact-picker";
import { cn } from "@/lib/utils";

export function ContactField({ value, onChange, readOnly, invalid, id, children }: {
  value: PickedContact | null;
  onChange: (contact: PickedContact) => void;
  readOnly?: boolean;
  invalid?: boolean;
  /** The search box's id, for a label. */
  id?: string;
  /** Buttons for the chosen contact (Chat, Profile). */
  children?: ReactNode;
}) {
  const t = useTranslations("ContactPicker");
  const [changing, setChanging] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const change = useRef<HTMLButtonElement>(null);

  useEffect(() => { if (changing) box.current?.querySelector("input")?.focus(); }, [changing]);
  const close = () => {
    setChanging(false);
    requestAnimationFrame(() => change.current?.focus());
  };

  if (value && !changing) return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl bg-muted/60 p-3" data-testid="contact-field">
      <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-foreground/[0.07] text-sm font-semibold text-foreground">
        {(value.name || value.phone || "?").charAt(0).toUpperCase()}
      </span>
      <span className="min-w-32 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{value.name || value.phone || t("noName")}</span>
        {value.name && value.phone && <span className="block truncate text-xs text-muted-foreground tabular-nums">{value.phone}</span>}
      </span>
      <span className="flex flex-wrap items-center gap-1.5">
        {children}
        {!readOnly && <Button ref={change} type="button" variant="ghost" size="sm" onClick={() => setChanging(true)}>{t("change")}</Button>}
      </span>
    </div>
  );
  if (readOnly) return <p className="rounded-2xl bg-muted/60 p-3 text-sm text-muted-foreground">{t("none")}</p>;
  return (
    <div ref={box} data-testid="contact-field" className={cn("flex items-center gap-1.5 rounded-2xl bg-muted/60 p-1.5", invalid && "ring-1 ring-destructive/50")}
      onKeyDown={(e) => {
        // Escape gives up the change, not the window around it.
        if (e.key === "Escape" && changing) { e.stopPropagation(); close(); }
      }}>
      <div className="min-w-0 flex-1 [&_input]:rounded-xl [&_input]:border-transparent [&_input]:bg-card">
        <ContactPicker id={id} value={null} onChange={(next) => { if (next) { onChange(next); close(); } }} />
      </div>
      {changing && <Button type="button" variant="ghost" size="sm" onClick={close}>{t("cancel")}</Button>}
    </div>
  );
}
