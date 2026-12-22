"use client";

// ie-c (INBOX_NEW_NUMBER_ENABLED): the "Message +91…" row of New message, for a typed number that is not a saved contact. The contact is
// saved only when the member sends the first template, so closing the dialog leaves nothing behind.
import { Check, UserPlus } from "lucide-react";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

type Send = (input: string, init: RequestInit) => Promise<Response>;

/** The contact id that stands for the typed number until it is saved. */
export const NEW_NUMBER_ID = "new-number";

/** A search that is a whole phone number (8 to 15 digits, spaces, dashes and a leading + allowed): its digits, else null (v2.1-k). */
export function contactPhoneTerm(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

/**
 * The digits of a number a new chat may start with: typed with + and country code, or exactly `trusted` (the digits an /inbox/open link
 * put in the search, already with the country code). Anything else is null: a country is never guessed.
 */
export function newNumberTerm(raw: string, trusted: string | null): string | null {
  const digits = contactPhoneTerm(raw);
  return digits && (raw.trim().startsWith("+") || digits === trusted) ? digits : null;
}

/** The typed number to offer as a new chat: a new number term that no listed contact has. */
export function newNumberToOffer(raw: string, trusted: string | null, contacts: readonly { phone: string | null }[]): string | null {
  const digits = newNumberTerm(raw, trusted);
  return digits && !contacts.some((c) => c.phone?.replace(/\D/g, "") === digits) ? digits : null;
}

/** Whether this member may message a new number; false on any failure. */
export async function loadNewNumberAvailable(send: (input: string) => Promise<Response>): Promise<boolean> {
  try {
    const res = await send("/api/inbox/new-number");
    return res.ok && ((await res.json()) as { available?: unknown }).available === true;
  } catch {
    return false;
  }
}

/** Finds or saves the contact for a typed number. */
export async function requestNewNumberContact(send: Send, digits: string): Promise<{ contactId: string } | { error: string }> {
  const res = await send("/api/inbox/new-number", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: `+${digits}` }),
  });
  const body = (await res.json().catch(() => null)) as { contact_id?: unknown; error?: unknown } | null;
  if (res.ok && typeof body?.contact_id === "string") return { contactId: body.contact_id };
  return { error: typeof body?.error === "string" ? body.error : `HTTP ${res.status}` };
}

/** Sends the first template of a chat. A typed number is saved as a contact first; when that is refused, nothing is sent. */
export async function sendFirstTemplate(
  send: Send, to: { contactId: string } | { digits: string }, template: Record<string, unknown>,
): Promise<{ contactId: string } | { error: string }> {
  const contact = "digits" in to ? await requestNewNumberContact(send, to.digits) : to;
  if ("error" in contact) return contact;
  const res = await send("/api/whatsapp/send", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contact_id: contact.contactId, message_type: "template", ...template }),
  });
  const payload = (await res.json().catch(() => ({}))) as { error?: string };
  return res.ok ? contact : { error: payload.error || `HTTP ${res.status}` };
}

export function NewNumberRow({ digits, selected, onSelect, onStart }: {
  digits: string; selected: boolean; onSelect: () => void; onStart: () => void;
}) {
  const t = useTranslations("Inbox.newMessage");
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onSelect}
      onDoubleClick={onStart}
      className={cn(
        "flex w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2 text-start transition-colors duration-150 focus-visible:outline-2",
        selected ? "bg-primary/10" : "hover:bg-muted"
      )}
    >
      <span aria-hidden className="bg-primary/10 text-primary inline-flex size-9 shrink-0 items-center justify-center rounded-full">
        <UserPlus className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn("truncate text-sm font-medium tabular-nums", selected && "text-primary")}>{t("newNumberTitle", { number: `+${digits}` })}</span>
        <span className="text-muted-foreground truncate text-xs">{t("newNumberSub")}</span>
      </span>
      <Check className={cn("size-4 shrink-0", selected ? "text-primary" : "invisible")} aria-hidden />
    </button>
  );
}
