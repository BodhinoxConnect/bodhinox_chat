"use client";

// The contact cards of a WhatsApp message (A02, 244), sent or received. Everything on a received card is a stranger's
// text, so it is shown as text only, never as a link. A masked member gets the numbers masked from the server.
import { Copy } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Ltr } from "@/components/ui/bdi";
import { MASK_CHAR } from "@/lib/inbox/masking";
import { initialsOf } from "./new-message-dialog";

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function ContactCardsBubble({ contacts }: { contacts: readonly unknown[] }) {
  const t = useTranslations("Inbox.extras");
  const tSidebar = useTranslations("Inbox.sidebar");
  const tActions = useTranslations("Inbox.actions");
  const tNew = useTranslations("Inbox.newMessage");
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(tActions("copied"));
    } catch {
      toast.error(tActions("copyFailed"));
    }
  };
  return (
    // bg-card keeps an outgoing bubble neutral, like sent buttons (inbox.css).
    <ul data-contact-cards aria-label={t("contactCard")}
      className="border-border bg-card text-card-foreground divide-border w-60 max-w-full divide-y overflow-hidden rounded-xl border">
      {contacts.map((value, index) => {
        const card = (value ?? {}) as Record<string, unknown>;
        const name = text(card.name), company = text(card.company);
        const phones = list(card.phones).map((entry) => text((entry as { phone?: unknown } | null)?.phone)).filter(Boolean);
        const emails = list(card.emails).map(text).filter(Boolean);
        const title = name || company || tNew("unnamed");
        return (
          <li key={index} className="flex items-start gap-2.5 p-2.5">
            <span aria-hidden className="bg-primary/10 text-primary grid size-9 shrink-0 place-items-center rounded-full text-[12px] font-semibold">
              {initialsOf(title)}
            </span>
            <div className="min-w-0 flex-1 text-sm break-words">
              <p dir="auto" className="customer-text font-medium">{title}</p>
              {name && company && <p dir="auto" className="customer-text text-muted-foreground text-xs">{company}</p>}
              {phones.map((phone, at) => (
                <p key={at} className="flex items-center gap-1 text-[13px] tabular-nums">
                  <span className="customer-text min-w-0"><Ltr>{phone}</Ltr></span>
                  {!phone.includes(MASK_CHAR) && (
                    <button type="button" onClick={() => void copy(phone)}
                      aria-label={tSidebar("copyValue", { field: phone })} title={tSidebar("copyValue", { field: phone })}
                      className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring grid size-7 shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2 pointer-coarse:size-11">
                      <Copy className="size-3.5" aria-hidden />
                    </button>
                  )}
                </p>
              ))}
              {emails.map((email, at) => <p key={at} className="customer-text text-muted-foreground text-[13px]"><Ltr>{email}</Ltr></p>)}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
