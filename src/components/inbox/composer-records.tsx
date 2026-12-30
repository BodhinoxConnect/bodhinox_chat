"use client";

// The composer's + menu: New order, New quote, New deal and New booking for the chat's
// contact, already chosen. Agents and above only (the same role the orders,
// quotes and deals APIs require); the composer hides the items otherwise.
// None of them sends a message by itself, so they stay usable when the
// 24-hour window is closed (a quote's or order's link send is checked by the server).
import { useCan } from "@/hooks/use-can";
import { useFeature } from "@/hooks/use-feature";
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
  email?: string | null;
  company?: string | null;
  city?: string | null;
}

export function ComposerRecordItems({ onOpen }: { onOpen: (record: ComposerRecord) => void }) {
  const t = useTranslations("Inbox.composer");
  const tb = useTranslations("Appointments.contactCard");
  // v3.2-a: each record belongs to its own area.
  const shopFeature = useFeature("commerce.checkout");
  const shop = useCan("send-messages", "shop") && shopFeature;
  const deals = useCan("send-messages", "deals");
  const appointmentsFeature = useFeature("appointments.manage");
  const appointments = useCan("send-messages", "appointments") && appointmentsFeature;
  if (!shop && !deals && !appointments) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
      <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-xs font-semibold">{t("menuCreate")}</DropdownMenuLabel>
      {/* Four records side by side as tiles: the menu stays short enough not to scroll. */}
      <div className="grid grid-cols-[repeat(4,auto)] pb-0.5">
        {shop && <DropdownMenuItem
          onClick={() => onOpen("order")}
          aria-label={t("newOrder")}
          title={t("newOrder")}
          className="min-w-0 flex-col justify-center gap-1! px-0! py-1.5 text-[11px] font-medium!"
        >
          <PanelIcon icon={ShoppingCart} tone="green" className="size-8 rounded-lg" />
          <span className="w-full truncate text-center">{t("createOrder")}</span>
        </DropdownMenuItem>}
        {shop && <DropdownMenuItem
          onClick={() => onOpen("quote")}
          aria-label={t("newQuote")}
          title={t("newQuote")}
          className="min-w-0 flex-col justify-center gap-1! px-0! py-1.5 text-[11px] font-medium!"
        >
          <PanelIcon icon={FileText} tone="blue" className="size-8 rounded-lg" />
          <span className="w-full truncate text-center">{t("createQuote")}</span>
        </DropdownMenuItem>}
        {deals && <DropdownMenuItem
          onClick={() => onOpen("deal")}
          aria-label={t("newDeal")}
          title={t("newDeal")}
          className="min-w-0 flex-col justify-center gap-1! px-0! py-1.5 text-[11px] font-medium!"
        >
          <PanelIcon icon={Handshake} tone="orange" className="size-8 rounded-lg" />
          <span className="w-full truncate text-center">{t("createDeal")}</span>
        </DropdownMenuItem>}
        {appointments && <DropdownMenuItem
          onClick={() => onOpen("booking")}
          aria-label={tb("newBooking")}
          title={tb("newBooking")}
          className="min-w-0 flex-col justify-center gap-1! px-0! py-1.5 text-[11px] font-medium!"
        >
          <PanelIcon icon={CalendarPlus} tone="pink" className="size-8 rounded-lg" />
          <span className="w-full truncate text-center">{t("createBooking")}</span>
        </DropdownMenuItem>}
      </div>
      </DropdownMenuGroup>
    </>
  );
}

export function ComposerRecordDialogs({ open, contact, conversationId, onClose }: {
  open: ComposerRecord | null;
  contact: ComposerContact;
  /** The open chat: an order made here belongs to it. */
  conversationId: string;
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
        conversationId={conversationId}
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
