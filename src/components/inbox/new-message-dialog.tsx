"use client";

// New message: pick a contact and a channel, then open their conversation.
// When the contact has none on WhatsApp yet, an approved template starts it
// (Meta allows nothing else outside the 24-hour window): the template picker
// opens and the send goes through /api/whatsapp/send with contact_id, which
// finds or creates the conversation. Instagram chats can only be started by
// the customer, so an Instagram choice opens an existing chat or says so.
// With two or more connected numbers a "Send from" picker chooses the number
// (the default one first): its conversation opens, or the template starts one there,
// and the template picker lists only that number's templates (its WABA).
// A number typed with + and country code that is not a saved contact gets its own
// row (ie-c, only when GET /api/inbox/new-number says so): it starts on WhatsApp
// with a template, and the contact is saved when that template is sent.
import { useEffect, useState } from "react";
import { Check, Loader2, Phone, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { NO_NUMBER, numberSelectOptions, pickableNumbers } from "@/components/settings/numbers/number-select";
import { FilterPill, PILL, PILL_ON } from "./search/inbox-search";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { useWhatsAppNumbers } from "@/components/settings/numbers/use-whatsapp-numbers";
import { authFetch } from "@/lib/auth/client";
import { createClient } from "@/lib/data/client";
import { CONVERSATION_SELECT, normalizeConversation } from "@/lib/inbox/conversations";
import { renderTemplateBody } from "@/lib/whatsapp/template-body";
import { cn } from "@/lib/utils";
import type { Conversation, ConversationChannel, MessageTemplate } from "@/types";
import {
  afterFailedTry, contactPhoneTerm, loadNewNumberAvailable, NEW_NUMBER_ID, newNumberTerm, newNumberToOffer, NewNumberRow, type NewNumberTry, sendFirstTemplate,
} from "./new-number";
import { TemplatePicker, type TemplateSendValues } from "./template-picker";
import { reportTemplateUsed } from "./template-state";

export { contactPhoneTerm };

interface ContactOption {
  id: string;
  name: string | null;
  phone: string | null;
  wa_user_id?: string | null;
  wa_username?: string | null;
  blocked_at: string | null;
}

/**
 * The contact's WhatsApp conversation to open (`rows` newest first): with a
 * chosen number, the one on that number, or a legacy one without a number
 * when the chosen number is the default (it replies from the default, as the
 * send route decides); never one on another number. Without a choice (one
 * number), the newest.
 */
export function pickWhatsAppConversation<T extends object>(
  rows: T[],
  numberId: string | null,
  defaultId: string | null
): T | null {
  if (!numberId) return rows[0] ?? null;
  const numberOf = (row: T) => (row as { whatsapp_config_id?: string | null }).whatsapp_config_id ?? null;
  return rows.find((row) => numberOf(row) === numberId)
    ?? (numberId === defaultId ? rows.find((row) => numberOf(row) === null) : undefined)
    ?? null;
}

export function initialsOf(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("") || "?";
}

/** A contact search term made safe for an ilike pattern. */
export function contactSearchTerm(raw: string): string {
  return raw.trim().replace(/[%_,()\\]/g, "").slice(0, 80);
}

/**
 * The contact filter for a search: the name, as always, and for a whole number also the exact stored number (v2.1-k), never a part of it.
 * The number is an OR beside the name, so names with digits are still found; for a member whose numbers are masked the server compiles
 * that comparison to FALSE (repositories/query.ts), so they get exactly the name search they had before.
 */
export function applyContactSearch<Q extends { ilike(field: string, pattern: string): Q; or(expression: string): Q }>(q: Q, raw: string): Q {
  const term = contactSearchTerm(raw);
  if (!term) return q;
  const phone = contactPhoneTerm(raw);
  return phone ? q.or(`name.ilike.*${term}*,phone_normalized.eq.${phone}`) : q.ilike("name", `%${term}%`);
}

/** The search row of New message, with the optional notice above it (v2.1-k). */
export function NewMessageSearchField({ search, searching, notice, onChange }: {
  search: string; searching: boolean; notice?: string; onChange: (value: string) => void;
}) {
  const t = useTranslations("Inbox.newMessage");
  return (
    <>
      {notice && <p className="text-muted-foreground border-border border-b px-4 py-2.5 text-[13px]">{notice}</p>}
      <div className="border-border flex h-14 shrink-0 items-center gap-3 border-b px-4">
        {searching ? (
          <Loader2 className="text-primary size-5 shrink-0 animate-spin" aria-hidden />
        ) : (
          <Search className="text-muted-foreground size-5 shrink-0" aria-hidden />
        )}
        <input
          type="search"
          value={search}
          autoFocus
          placeholder={t("searchPlaceholder")}
          aria-label={t("contact")}
          onChange={(event) => onChange(event.target.value)}
          className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none! [&::-webkit-search-cancel-button]:hidden"
        />
        <kbd className="border-border text-muted-foreground hidden shrink-0 rounded-md border px-1.5 py-0.5 font-sans text-[11px] sm:inline">Esc</kbd>
      </div>
    </>
  );
}

export function NewMessageDialog({
  open,
  onOpenChange,
  channels,
  onOpen,
  initialSearch,
  notice,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The channels this inbox can start on (the workspace's enabled ones in scope). */
  channels: ConversationChannel[];
  /** Open (and list) this conversation. */
  onOpen: (conversation: Conversation) => void;
  /** v2.1-k: fills the search when the dialog opens (an /inbox/open link with no chat yet). */
  initialSearch?: string;
  /** v2.1-k: a muted line above the search field. */
  notice?: string;
}) {
  const t = useTranslations("Inbox.newMessage");
  const tc = useTranslations("Inbox.channel");
  const tn = useTranslations("whatsappNumbers");
  const composerTools = useWorkspaceChannels().data?.composerTools === true;
  // "Send from": only with two or more connected numbers; null sends from the default.
  const { numbers } = useWhatsAppNumbers();
  // Per-channel team access: only the numbers this member may work on (the send route enforces it).
  const limited = numbers.some((n) => n.accessible === false);
  const sendable = pickableNumbers(numbers).filter((n) => n.accessible !== false);
  const defaultNumberId = sendable.find((n) => n.is_default)?.id ?? (limited ? sendable[0]?.id ?? null : null);
  const [chosenNumber, setChosenNumber] = useState<string | null>(null);
  // A limited member always names the number, since the workspace default may not be theirs.
  const fromNumber = sendable.length > 1 || limited ? (chosenNumber ?? defaultNumberId) : null;
  const fromWaba = fromNumber ? (sendable.find((n) => n.id === fromNumber)?.waba_id ?? null) : undefined;
  const [search, setSearch] = useState(initialSearch ?? "");
  const [contacts, setContacts] = useState<ContactOption[]>([]);
  const [searching, setSearching] = useState(false);
  // The search the listed contacts belong to: a new number is offered only once its own search has answered.
  const [listedFor, setListedFor] = useState<string | null>(null);
  const [newAllowed, setNewAllowed] = useState(false);
  // The last first template to a typed number that failed: the next Start looks for its chat before anything else.
  const [failedTry, setFailedTry] = useState<NewNumberTry | null>(null);
  const [contactId, setContactId] = useState("");
  const [channel, setChannel] = useState<ConversationChannel>(channels[0] ?? "whatsapp");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const activeChannel = channels.includes(channel) ? channel : (channels[0] ?? "whatsapp");

  useEffect(() => {
    if (open && initialSearch) setSearch(initialSearch);
  }, [open, initialSearch]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void loadNewNumberAvailable(authFetch).then((available) => { if (live) setNewAllowed(available); });
    return () => { live = false; };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    const timer = setTimeout(() => {
      setSearching(true);
      const q = applyContactSearch(
        createClient().from("contacts").select("id,name,phone,wa_user_id,wa_username,blocked_at").order("name").limit(20),
        search,
      );
      void q.then(({ data }) => {
        if (!live) return;
        setContacts(((data ?? []) as ContactOption[]).filter((c) => !c.blocked_at));
        setListedFor(search);
        setSearching(false);
      });
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, search]);

  const reset = () => {
    setSearch("");
    setContactId("");
    setChosenNumber(null);
    setFailedTry(null);
    setError("");
    setBusy(false);
  };
  const close = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const picked = contacts.find((c) => c.id === contactId) ?? null;
  const newAvailable = newAllowed && channels.includes("whatsapp") && listedFor === search;
  const newDigits = newAvailable ? newNumberToOffer(search, initialSearch ?? null, contacts) : null;
  const needsPlus = newAvailable && !!contactPhoneTerm(search) && !newNumberTerm(search, initialSearch ?? null);
  const pickedNew = contactId === NEW_NUMBER_ID ? newDigits : null;

  const findConversation = async (id: string, on: ConversationChannel): Promise<Conversation | null> => {
    const { data, error: failure } = await createClient()
      .from("conversations")
      .select(CONVERSATION_SELECT)
      .eq("contact_id", id)
      .eq("channel", on)
      .order("last_message_at", { ascending: false, nullsFirst: false })
      .limit(on === "whatsapp" && fromNumber ? 50 : 1);
    // A failed lookup must not read as "no chat yet": a template would then be sent into a chat nobody saw.
    if (failure) throw new Error("conversation lookup failed");
    type Row = Parameters<typeof normalizeConversation>[0];
    const rows = (Array.isArray(data) ? data : data ? [data] : []) as Row[];
    const row = on === "whatsapp" ? pickWhatsAppConversation(rows, fromNumber, defaultNumberId) : rows[0];
    return row ? normalizeConversation(row) : null;
  };

  const openExisting = (conversation: Conversation) => {
    toast.success(t("openedExisting"));
    close(false);
    onOpen(conversation);
  };

  const start = async () => {
    const attempt = failedTry && (failedTry.digits === pickedNew || failedTry.contactId === picked?.id) ? failedTry : null;
    if (attempt && activeChannel === "whatsapp") {
      setBusy(true);
      setError("");
      try {
        const next = await afterFailedTry(attempt, (id) => findConversation(id, "whatsapp"));
        if (next === "unclear") setError(t("maybeSent"));
        else if (next === "template") setTemplateOpen(true);
        else openExisting(next.chat);
      } catch {
        setError(t("failed"));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (pickedNew) {
      setTemplateOpen(true);
      return;
    }
    if (!picked) {
      setError(t("chooseContact"));
      return;
    }
    if (activeChannel === "whatsapp" && !picked.phone && !picked.wa_user_id) {
      setError(t("noNumber", { name: picked.name || t("thisContact") }));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const existing = await findConversation(picked.id, activeChannel);
      if (existing) {
        openExisting(existing);
        return;
      }
      if (activeChannel === "instagram") {
        setError(t("instagramStartsWithCustomer"));
        return;
      }
      // A new WhatsApp chat starts with an approved template.
      setTemplateOpen(true);
    } catch {
      setError(t("failed"));
    } finally {
      setBusy(false);
    }
  };

  const sendTemplate = async (template: MessageTemplate, values: TemplateSendValues) => {
    const to = pickedNew ? { digits: pickedNew } : picked ? { contactId: picked.id } : null;
    if (!to) return;
    setBusy(true);
    try {
      const sent = await sendFirstTemplate(authFetch, to, {
        template_name: template.name,
        template_language: template.language,
        template_message_params: values,
        template_params: values.body,
        content_text: renderTemplateBody(template.body_text, values.body),
        ...(fromNumber ? { whatsapp_config_id: fromNumber } : {}),
      }, (id) => findConversation(id, "whatsapp"));
      if ("error" in sent) {
        if (sent.attempt) setFailedTry(sent.attempt);
        // It may have been sent: the server's text says so, without "could not send" around it.
        toast.error(sent.attempt?.unclear ? t("maybeSent") : sent.uncertain ? sent.error : t("sendFailed", { reason: sent.error }));
        return;
      }
      if ("chat" in sent) {
        openExisting(sent.chat);
        return;
      }
      if ("savedAs" in sent) {
        // Lists and chooses the saved contact; the member starts again knowing who it is.
        setSearch(`+${sent.savedAs}`);
        setContactId(sent.contactId);
        toast.info(t("savedAs", { number: `+${sent.savedAs}` }));
        return;
      }
      if (composerTools) void reportTemplateUsed(template.id);
      // Sent: a failed lookup only means the chat does not open by itself.
      const created = await findConversation(sent.contactId, "whatsapp").catch(() => null);
      toast.success(t("started", { name: picked ? picked.name || whatsappLabel(picked) : `+${pickedNew}` }));
      close(false);
      if (created) onOpen(created);
    } catch {
      toast.error(t("failed"));
    } finally {
      setBusy(false);
    }
  };

  // A contact who withholds their number (WhatsApp username): @username, never the opaque BSUID.
  const whatsappLabel = (c: ContactOption) => c.phone || (c.wa_username ? `@${c.wa_username}` : t("whatsappUser"));

  const hint = pickedNew
    ? t("hintNewNumber", { to: `+${pickedNew}` })
    : !picked
    ? t("hintPick")
    : activeChannel === "whatsapp"
      ? picked.phone || picked.wa_user_id
        ? t("hintWhatsapp", { to: whatsappLabel(picked) })
        : ""
      : t("hintInstagram");

  return (
    <>
      <Dialog open={open} onOpenChange={close}>
        {/* The same shape as message search: one large field, a row of pills, then the list. */}
        <DialogContent
          showCloseButton={false}
          className="top-[12vh] flex max-h-[76vh]! translate-y-0 flex-col gap-0 overflow-hidden! p-0 sm:max-w-lg"
          data-support-area="inbox.new-message"
        >
          <DialogTitle className="sr-only">{t("title")}</DialogTitle>
          <DialogDescription className="sr-only">{t("description")}</DialogDescription>
          <form
            className="flex min-h-0 min-w-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void start();
            }}
          >
            <NewMessageSearchField search={search} searching={searching} notice={notice} onChange={(value) => {
              setSearch(value);
              setError("");
              // A choice of the typed number never carries over to another one.
              if (contactId === NEW_NUMBER_ID) setContactId("");
            }} />

            {(channels.length > 1 || (activeChannel === "whatsapp" && sendable.length > 1)) && (
              <div className="border-border flex shrink-0 flex-wrap items-center gap-1.5 border-b px-4 py-2.5">
                {channels.length > 1 && (
                  <div role="radiogroup" aria-label={t("channel")} className="flex items-center gap-1.5">
                    {channels.map((value) => (
                      <button
                        key={value}
                        type="button"
                        role="radio"
                        aria-checked={activeChannel === value}
                        onClick={() => {
                          setChannel(value);
                          setError("");
                          if (value !== "whatsapp" && contactId === NEW_NUMBER_ID) setContactId("");
                        }}
                        className={cn(PILL, activeChannel === value && PILL_ON)}
                      >
                        <span
                          aria-hidden
                          className={cn("size-2 shrink-0 rounded-full", value === "instagram" ? "bg-pink-500" : "bg-green-500")}
                        />
                        {tc(value)}
                      </button>
                    ))}
                  </div>
                )}
                {activeChannel === "whatsapp" && sendable.length > 1 && (
                  <FilterPill<string>
                    label={tn("picker.sendFrom")}
                    icon={Phone}
                    value={fromNumber ?? ""}
                    highlight={false}
                    wide
                    onChange={(value) => {
                      setChosenNumber(value || null);
                      setError("");
                    }}
                    options={numberSelectOptions(
                      sendable,
                      fromNumber,
                      tn("picker.defaultNumberUnset"),
                      tn as unknown as Parameters<typeof numberSelectOptions>[3]
                    )
                      .filter((option) => option.value !== NO_NUMBER)
                      .map((option) => ({ value: option.value, label: option.label }))}
                  />
                )}
              </div>
            )}

            <div role="listbox" aria-label={t("contact")} className="min-h-0 flex-1 overflow-y-auto p-2 slim-scroll">
              {newDigits && (
                <NewNumberRow
                  digits={newDigits}
                  selected={!!pickedNew}
                  onSelect={() => {
                    setContactId(NEW_NUMBER_ID);
                    setChannel("whatsapp");
                    setError("");
                  }}
                  onStart={() => void start()}
                />
              )}
              {searching && contacts.length === 0 ? (
                <p className="text-muted-foreground flex items-center justify-center gap-2 py-10 text-sm">{t("searching")}</p>
              ) : contacts.length === 0 ? (
                !newDigits && (
                  <p className="text-muted-foreground py-10 text-center text-sm">
                    {needsPlus ? t("newNumberNeedsPlus") : t("noContacts")}
                  </p>
                )
              ) : (
                contacts.map((c) => {
                  const selected = c.id === contactId;
                  const name = c.name || (c.phone || c.wa_user_id ? whatsappLabel(c) : t("unnamed"));
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => {
                        setContactId(c.id);
                        setError("");
                        if (!c.phone && !c.wa_user_id && channels.includes("instagram")) setChannel("instagram");
                      }}
                      onDoubleClick={() => void start()}
                      className={cn(
                        "flex w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2 text-start transition-colors duration-150 focus-visible:outline-2",
                        selected ? "bg-primary/10" : "hover:bg-muted"
                      )}
                    >
                      <span
                        aria-hidden
                        className="bg-primary/10 text-primary inline-flex size-9 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold"
                      >
                        {initialsOf(name)}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className={cn("truncate text-sm font-medium", selected && "text-primary")}>{name}</span>
                        {c.phone && c.name && <span className="text-muted-foreground truncate text-xs tabular-nums">{c.phone}</span>}
                      </span>
                      <Check className={cn("size-4 shrink-0", selected ? "text-primary" : "invisible")} aria-hidden />
                    </button>
                  );
                })
              )}
            </div>

            <div className="border-border flex shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t px-4 py-3">
              {/* Phones put the hint on its own line so it is not squeezed beside the buttons. */}
              <p
                role={error ? "alert" : undefined}
                className={cn("line-clamp-2 min-w-0 basis-full text-xs sm:basis-0 sm:flex-1", error ? "text-destructive font-medium" : "text-muted-foreground")}
              >
                {error || hint}
              </p>
              <Button type="button" variant="ghost" size="sm" onClick={() => close(false)}>{t("cancel")}</Button>
              <Button type="submit" size="sm" disabled={busy || (!picked && !pickedNew)}>
                {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                {t("start")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <TemplatePicker open={templateOpen} onOpenChange={setTemplateOpen} numberWabaId={fromWaba}
        onSelect={(template, values) => void sendTemplate(template, values)} />
    </>
  );
}
