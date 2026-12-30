"use client";

// Share 1 to 5 contact cards in a WhatsApp chat (A02, 244): saved contacts, by id, or a card typed here. The server reads
// a saved contact's name and number itself and checks everything again (extras-send.ts).
import { useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, Loader2, Plus, Search, Send, X } from "lucide-react";
import { useTranslations } from "next-intl";

import { Ltr } from "@/components/ui/bdi";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAreaAccess } from "@/hooks/use-area";
import { createClient } from "@/lib/data/client";
import { MASK_CHAR } from "@/lib/inbox/masking";
import { cn } from "@/lib/utils";
import { CONTACT_CARDS_MAX, parseContactCardInputs, type ContactCard } from "@/lib/whatsapp/contact-cards";
import { parseInternationalPhone, sanitizePhoneForMeta } from "@/lib/whatsapp/phone-utils";
import { applyContactSearch, initialsOf } from "./new-message-dialog";

/** One card as POST /api/whatsapp/send takes it. */
export type ContactCardRequest = { contact_id: string } | { name: string; phone?: string; company?: string; email?: string };
export interface SendContactsPayload {
  contacts: ContactCardRequest[];
  /** The same cards for the bubble that shows while it sends. */
  cards: ContactCard[];
}

interface Chosen { key: string; request: ContactCardRequest; card: ContactCard }
interface SavedContact { id: string; name: string | null; phone: string | null }

const EMPTY = { name: "", phone: "", company: "", email: "" };
type CardForm = typeof EMPTY;

/** The typed card, or the field to correct ('phone' too when there is neither a number nor an email). */
export function readCardForm(form: CardForm): { request: ContactCardRequest; card: ContactCard } | { field: "name" | "phone" | "email"; missing?: true } {
  const typed = Object.fromEntries(Object.entries(form).map(([key, value]) => [key, value.trim()])) as CardForm;
  if (!typed.name) return { field: "name" };
  if (typed.phone && !parseInternationalPhone(typed.phone)) return { field: "phone" };
  if (!typed.phone && !typed.email) return { field: "phone", missing: true };
  const request = {
    name: typed.name,
    ...(typed.phone ? { phone: typed.phone } : {}),
    ...(typed.company ? { company: typed.company } : {}),
    ...(typed.email ? { email: typed.email } : {}),
  };
  const parsed = parseContactCardInputs([request])?.[0];
  // Name, number and lengths (the inputs' maxLength) are right, so only the email is left.
  return parsed && "card" in parsed ? { request, card: parsed.card } : { field: "email" };
}

/** One row of a grouped list: a quiet card with hairlines between its rows (as in the location window). */
const GROUP = "divide-border border-border bg-muted/40 divide-y overflow-hidden rounded-xl border";
const FIELD = "h-11 rounded-none border-0 bg-transparent px-3 focus-visible:ring-0 dark:bg-transparent";
const ROW_FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

export function ContactCardDialog({ open, onOpenChange, onSend }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSend: (payload: SendContactsPayload) => void;
}) {
  const t = useTranslations("Inbox.extras");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-contact-card-dialog>
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        {/* Mounted with the window, so each opening starts empty. */}
        <CardPicker
          onCancel={() => onOpenChange(false)}
          onSend={(payload) => {
            onSend(payload);
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

/** The window's content; exported for its test. */
export function CardPicker({ onCancel, onSend }: { onCancel: () => void; onSend: (payload: SendContactsPayload) => void }) {
  const t = useTranslations("Inbox.extras");
  const tNew = useTranslations("Inbox.newMessage");
  const tSidebar = useTranslations("Inbox.sidebar");
  const tComposer = useTranslations("Inbox.composer");
  const tForm = useTranslations("Contacts.form");
  const tPicker = useTranslations("Inbox.templatePicker");
  const [chosen, setChosen] = useState<Chosen[]>([]);
  const [typing, setTyping] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<{ field: keyof CardForm; missing?: true } | null>(null);
  const [search, setSearch] = useState("");
  const [saved, setSaved] = useState<SavedContact[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [searching, setSearching] = useState(true);
  const sent = useRef(false);
  // v3.2-b: a custom role without contacts has no saved ones to choose from; a typed card still goes.
  const noContacts = useAreaAccess().isClosed("contacts");
  const full = chosen.length >= CONTACT_CARDS_MAX;
  // The server refuses a saved contact from a member who sees masked numbers.
  const masked = saved?.some((contact) => contact.phone?.includes(MASK_CHAR)) ?? false;

  useEffect(() => {
    if (noContacts) return;
    let live = true;
    const timer = setTimeout(() => {
      setSearching(true);
      void applyContactSearch(createClient().from("contacts").select("id,name,phone").order("name").limit(20), search)
        .then(({ data, error: refused }) => {
          if (!live) return;
          setFailed(!!refused);
          setSaved((data ?? []) as SavedContact[]);
          setSearching(false);
        }, () => {
          // No connection: say so, and do not leave the results of an earlier search.
          if (!live) return;
          setFailed(true);
          setSaved([]);
          setSearching(false);
        });
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, noContacts]);

  const toggle = (contact: SavedContact) => setChosen((list) => {
    if (list.some((item) => item.key === contact.id)) return list.filter((item) => item.key !== contact.id);
    if (list.length >= CONTACT_CARDS_MAX || !contact.phone) return list;
    const phone = `+${sanitizePhoneForMeta(contact.phone)}`;
    return [...list, { key: contact.id, request: { contact_id: contact.id }, card: { name: contact.name?.trim() || phone, phones: [{ phone }] } }];
  });

  /** The typed card with those chosen before it; marks the wrong field when there is one. */
  const withTyped = (): Chosen[] | null => {
    const read = readCardForm(form);
    if ("field" in read) {
      setError(read);
      document.getElementById(`contact-card-${read.field}`)?.focus();
      return null;
    }
    return [...chosen, { key: crypto.randomUUID(), ...read }];
  };
  const keepTyped = () => {
    const next = withTyped();
    if (!next) return;
    setChosen(next);
    setForm(EMPTY);
    setTyping(false);
  };
  const submit = () => {
    // The form stays while the window closes: a second Enter must not send the cards again.
    if (sent.current) return;
    const list = typing ? withTyped() : chosen;
    if (!list?.length) return;
    sent.current = true;
    onSend({ contacts: list.map((item) => item.request), cards: list.map((item) => item.card) });
  };

  const field = (key: keyof CardForm, label: string, props: React.ComponentProps<typeof Input>) => (
    <Input id={`contact-card-${key}`} value={form[key]} aria-label={label} placeholder={label}
      onChange={(event) => {
        setForm((prev) => ({ ...prev, [key]: event.target.value }));
        setError(null);
      }}
      aria-invalid={error?.field === key} aria-describedby={error?.field === key ? "contact-card-error" : key === "phone" ? "contact-card-hint" : undefined}
      {...props} className={cn(FIELD, props.className)} />
  );

  return (
    <form
      className="min-w-0 space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {chosen.length > 0 && (
        <ul aria-label={t("chosen", { count: chosen.length, max: CONTACT_CARDS_MAX })} className="flex flex-wrap gap-1.5">
          {chosen.map((item) => (
            <li key={item.key} className="bg-primary/10 text-primary flex min-w-0 max-w-full items-center gap-1 rounded-full ps-3 text-[13px] font-medium">
              <span dir="auto" className="customer-text truncate">{item.card.name}</span>
              <button type="button" onClick={() => setChosen((list) => list.filter((other) => other.key !== item.key))}
                aria-label={tComposer("removeFile", { name: item.card.name })}
                className="hover:bg-primary/10 focus-visible:ring-ring grid size-7 shrink-0 place-items-center rounded-full outline-none focus-visible:ring-2 pointer-coarse:size-11">
                <X className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      {typing ? (
        <>
          <Button type="button" variant="ghost" size="sm" className="text-primary -ms-2 gap-1" onClick={() => { setTyping(false); setError(null); }}>
            <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden />
            {noContacts ? tPicker("back") : t("savedContacts")}
          </Button>
          <div className={GROUP}>
            {field("name", tSidebar("name"), { autoFocus: true, maxLength: 100, dir: "auto" })}
            {field("phone", tForm("phoneLabel"), { type: "tel", maxLength: 40, dir: "ltr", className: "rtl:text-end" })}
            {field("company", tSidebar("company"), { maxLength: 100, dir: "auto" })}
            {field("email", tSidebar("email"), { inputMode: "email", maxLength: 254, dir: "ltr", className: "rtl:text-end" })}
          </div>
          <div className="px-1 text-xs">
            {error && (
              <p id="contact-card-error" role="alert" className="text-destructive">
                {t(error.field === "name" ? "nameNeeded" : error.field === "email" ? "emailError" : error.missing ? "phoneOrEmail" : "phoneError")}
              </p>
            )}
            {!error && <p id="contact-card-hint" className="text-muted-foreground">{t("phoneError")}</p>}
          </div>
        </>
      ) : (
        <>
          {!noContacts && <label className="border-border bg-background focus-within:ring-ring/50 flex h-9 items-center gap-2 rounded-lg border px-2.5 focus-within:ring-2 pointer-coarse:h-11">
            {searching ? <Loader2 className="text-muted-foreground size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
              : <Search className="text-muted-foreground size-4 shrink-0" aria-hidden />}
            <input type="search" autoFocus value={search} maxLength={80} onChange={(event) => setSearch(event.target.value)}
              // Enter searches; it must not send the cards chosen so far.
              onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
              placeholder={tNew("searchPlaceholder")} aria-label={tNew("searchPlaceholder")}
              className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none! pointer-coarse:text-base" />
          </label>}
          <div className={GROUP}>
            <button type="button" disabled={full} onClick={() => setTyping(true)}
              className={cn("text-primary hover:bg-muted flex h-11 w-full items-center gap-2 px-3 text-sm transition-colors disabled:opacity-50", ROW_FOCUS)}>
              <Plus className="size-4" aria-hidden />
              {t("typeCard")}
            </button>
            {noContacts ? null : masked ? (
              <p className="text-muted-foreground px-3 py-3 text-xs">{t("refused.phone_masked")}</p>
            ) : saved?.length ? (
              <ul aria-label={t("savedContacts")} aria-busy={searching} className="divide-border slim-scroll max-h-64 divide-y overflow-y-auto">
                {saved.map((contact) => {
                  const on = chosen.some((item) => item.key === contact.id);
                  const name = contact.name?.trim() || contact.phone || tNew("unnamed");
                  return (
                    <li key={contact.id}>
                      <button type="button" aria-pressed={on} disabled={!contact.phone || (full && !on)} onClick={() => toggle(contact)}
                        className={cn("hover:bg-muted flex min-h-12 w-full min-w-0 items-center gap-3 px-3 py-1.5 text-start transition-colors disabled:opacity-50", ROW_FOCUS)}>
                        <span aria-hidden className="bg-primary/10 text-primary grid size-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold">{initialsOf(name)}</span>
                        <span className="min-w-0 flex-1">
                          <span dir="auto" className="customer-text block truncate text-sm font-medium">{name}</span>
                          <span className="text-muted-foreground block truncate text-xs tabular-nums">
                            {contact.phone ? <Ltr>{contact.phone}</Ltr> : t("refused.contact_no_phone")}
                          </span>
                        </span>
                        <Check className={cn("text-primary size-4 shrink-0", !on && "invisible")} aria-hidden />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p role="status" className="text-muted-foreground px-3 py-6 text-center text-sm">
                {saved === null ? tNew("searching") : failed ? t("loadFailed") : tNew("noContacts")}
              </p>
            )}
          </div>
          <p role="status" className="text-muted-foreground px-1 text-xs">{t("chosen", { count: chosen.length, max: CONTACT_CARDS_MAX })}</p>
        </>
      )}
      <DialogFooter>
        {typing
          ? <Button type="button" variant="outline" disabled={chosen.length + 1 >= CONTACT_CARDS_MAX} onClick={keepTyped}>{t("addAnother")}</Button>
          : <Button type="button" variant="outline" onClick={onCancel}>{tComposer("cancel")}</Button>}
        <Button type="submit" disabled={!typing && !chosen.length}>
          <Send className="size-4 rtl:-scale-x-100" aria-hidden />
          {tComposer("send")}
        </Button>
      </DialogFooter>
    </form>
  );
}
