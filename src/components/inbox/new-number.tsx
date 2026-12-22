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

/** Finds or saves the contact for a typed number. `phone`: its stored digits, which can differ from the typed ones by a trunk zero. */
export async function requestNewNumberContact(send: Send, digits: string): Promise<{ contactId: string; created: boolean; phone: string } | { error: string }> {
  const res = await send("/api/inbox/new-number", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: `+${digits}` }),
  });
  const body = (await res.json().catch(() => null)) as { contact_id?: unknown; created?: unknown; phone?: unknown; error?: unknown } | null;
  if (res.ok && typeof body?.contact_id === "string")
    return { contactId: body.contact_id, created: body.created === true, phone: typeof body.phone === "string" ? body.phone : digits };
  return { error: typeof body?.error === "string" ? body.error : `HTTP ${res.status}` };
}

/** A first template to a typed number that did not go through. `unclear`: it may have reached the customer all the same. */
export interface NewNumberTry { digits: string; contactId: string; unclear: boolean }

export type FirstSend<C> =
  /** Sent. */
  | { contactId: string }
  /** Not sent: the number already has this chat. */
  | { chat: C }
  /** Not sent: the number is saved as a contact with this other form of it (digits). */
  | { savedAs: string; contactId: string }
  /** Not sent, or not known to be. `attempt` is there once the contact of a typed number exists; `uncertain` when `error` already says it may have been sent. */
  | { error: string; attempt?: NewNumberTry; uncertain?: true };

/** The message may have gone out: Meta's answer was lost, or our server failed on the way (see refusalBody in the send route). */
const isUnclear = (status: number, body: { code?: unknown; meta_code?: unknown }) =>
  typeof body.meta_code !== "number" && (status >= 500 || body.code === "send_uncertain");

/**
 * Sends the first template of a chat. A typed number is saved as a contact first; when that is refused, nothing is sent. When the number
 * turns out to be saved already, its chat (`findChat`) or the saved contact comes back instead, and nothing is sent either.
 */
export async function sendFirstTemplate<C>(
  send: Send, to: { contactId: string } | { digits: string }, template: Record<string, unknown>, findChat: (contactId: string) => Promise<C | null>,
): Promise<FirstSend<C>> {
  let contactId: string;
  if ("digits" in to) {
    const contact = await requestNewNumberContact(send, to.digits);
    if ("error" in contact) return contact;
    contactId = contact.contactId;
    if (!contact.created) {
      const chat = await findChat(contactId);
      if (chat) return { chat };
      if (contact.phone !== to.digits) return { savedAs: contact.phone, contactId };
    }
  } else contactId = to.contactId;
  const failed = (error: string, unclear: boolean): FirstSend<C> =>
    ("digits" in to ? { error, attempt: { digits: to.digits, contactId, unclear } } : { error });
  let res: Response;
  try {
    res = await send("/api/whatsapp/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contact_id: contactId, message_type: "template", ...template }),
    });
  } catch (error) {
    // The request may have arrived even though its answer did not.
    if ("digits" in to) return failed("network", true);
    throw error;
  }
  if (res.ok) return { contactId };
  const body = ((await res.json().catch(() => null)) ?? {}) as { error?: string; code?: unknown; meta_code?: unknown };
  return {
    ...failed(body.error || `HTTP ${res.status}`, isUnclear(res.status, body)),
    ...(body.error && body.code === "send_uncertain" ? { uncertain: true as const } : {}),
  };
}

/**
 * What Start does after a failed first template to this number: open the chat that try made, or choose a template again. "unclear" when
 * there is no chat to show but the template may have arrived: never a second one blind.
 */
export async function afterFailedTry<C>(attempt: NewNumberTry, findChat: (contactId: string) => Promise<C | null>): Promise<{ chat: C } | "template" | "unclear"> {
  const chat = await findChat(attempt.contactId);
  return chat ? { chat } : attempt.unclear ? "unclear" : "template";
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
