"use client";

// The composer's + menu: New order, New quote, New deal and New booking for the chat's
// contact, already chosen. Agents and above only (the same role the orders,
// quotes and deals APIs require); the composer hides the items otherwise.
// None of them sends a message by itself, so they stay usable when the
// 24-hour window is closed (a quote's or order's link send is checked by the server).
import { useTranslations } from "next-intl";
import { CalendarPlus, FileText, Handshake, ShoppingCart } from "lucide-react";
import { useEffect } from "react";

import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { PanelIcon } from "./panel-icon";
import { NewOrderDialog } from "@/components/commerce/orders/new-order-dialog";
import { NewDealSheet } from "@/components/pipelines/new-deal-sheet";
import { useNewBookingDialog } from "@/components/appointments/contact-appointments-card";
import { announceContactRecordsChanged } from "@/lib/inbox/panel-reload";

export type ComposerRecord = "order" | "quote" | "deal" | "booking";
export interface ComposerContact {
  id: string;
  name?: string | null;
  phone?: string | null;
}

export function ComposerRecordItems({ onOpen }: { onOpen: (record: ComposerRecord) => void }) {
  const t = useTranslations("Inbox.composer");
  const tb = useTranslations("Appointments.contactCard");
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
      <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-[11px] font-semibold tracking-wide uppercase">{t("menuCreate")}</DropdownMenuLabel>
      <DropdownMenuItem onClick={() => onOpen("order")}>
        <PanelIcon icon={ShoppingCart} tone="green" className="size-7 rounded-lg" />
        {t("newOrder")}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => onOpen("quote")}>
        <PanelIcon icon={FileText} tone="blue" className="size-7 rounded-lg" />
        {t("newQuote")}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => onOpen("deal")}>
        <PanelIcon icon={Handshake} tone="orange" className="size-7 rounded-lg" />
        {t("newDeal")}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => onOpen("booking")}>
        <PanelIcon icon={CalendarPlus} tone="pink" className="size-7 rounded-lg" />
        {tb("newBooking")}
      </DropdownMenuItem>
      </DropdownMenuGroup>
    </>
  );
}

export function ComposerRecordDialogs({ open, contact, onClose }: {
  open: ComposerRecord | null;
  contact: ComposerContact;
  onClose: () => void;
}) {
  const defaultContact = { id: contact.id, name: contact.name ?? null, phone: contact.phone ?? null };
  // The booking dialog (batch 3) owns its own open state; the menu choice just opens it.
  const created = () => {
    announceContactRecordsChanged(contact.id);
    onClose();
  };
  const booking = useNewBookingDialog({ id: contact.id, name: contact.name ?? null }, () => announceContactRecordsChanged(contact.id));
  const openBooking = booking.open;
  useEffect(() => {
    if (open !== "booking") return;
    openBooking();
    onClose();
  }, [open, openBooking, onClose]);
  return (
    <>
      <NewOrderDialog
        open={open === "order" || open === "quote"}
        mode={open === "quote" ? "quote" : "order"}
        defaultContact={defaultContact}
        onOpenChange={(value) => !value && onClose()}
        onCreated={created}
      />
      <NewDealSheet
        open={open === "deal"}
        defaultContact={defaultContact}
        onOpenChange={(value) => !value && onClose()}
        onSaved={created}
      />
      {booking.dialog}
    </>
  );
}
