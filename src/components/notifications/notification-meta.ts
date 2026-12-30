// Shared by the Notifications page and the header's floating panel: an icon and
// colour per type, the filter groups, the day a notification falls in and where
// opening one goes.

import {
  AlarmClock,
  AtSign,
  Bell,
  CalendarCheck,
  CalendarClock,
  CalendarX,
  CalendarOff,
  CircleAlert,
  ClipboardList,
  CreditCard,
  FileCheck,
  FileX,
  Flame,
  Headset,
  KeyRound,
  LifeBuoy,
  ListChecks,
  Megaphone,
  MessageSquare,
  PhoneIncoming,
  PhoneMissed,
  Smartphone,
  UserPlus,
  Webhook,
  Zap,
} from "lucide-react";
import type { Notification } from "@/types";
import { safeNotificationLink } from "@/lib/notifications/link";

type Type = Notification["type"];

export const TYPE_ICON: Partial<Record<Type, typeof Bell>> = {
  conversation_assigned: UserPlus,
  whatsapp_number_health: Smartphone,
  instagram_account_health: AtSign,
  instagram_post_failed: CircleAlert,
  payment_received: CreditCard,
  assigned_message: MessageSquare,
  mention: AtSign,
  sla_breach: AlarmClock,
  campaign_finished: Megaphone,
  template_rejected: FileX,
  billing: CreditCard,
  appointment_booked: CalendarCheck,
  appointment_cancelled: CalendarX,
  appointment_rescheduled: CalendarClock,
  appointment_no_show: CalendarOff,
  automation_notice: Zap,
  webhook_disabled: Webhook,
  support_update: LifeBuoy,
  flow_failed: CircleAlert,
  handoff_unassigned: Headset,
  incoming_call: PhoneIncoming,
  missed_call: PhoneMissed,
  new_message_any: MessageSquare,
  new_lead: UserPlus,
  template_approved: FileCheck,
  ai_key_failing: KeyRound,
  automation_summary: ClipboardList,
  task_due: ListChecks,
  hot_lead: Flame,
};

// A colour per kind: assignments blue, mentions violet, health amber, money green,
// overdue and failed automations red, campaigns pink, bookings sky, automations orange.
export const TYPE_TONE: Partial<Record<Type, string>> = {
  conversation_assigned: "bg-blue-500/12 text-blue-600 dark:text-blue-400",
  assigned_message: "bg-blue-500/12 text-blue-600 dark:text-blue-400",
  mention: "bg-violet-500/12 text-violet-600 dark:text-violet-400",
  whatsapp_number_health: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  instagram_account_health: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  instagram_post_failed: "bg-red-500/10 text-red-600 dark:text-red-400",
  template_rejected: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  webhook_disabled: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  payment_received: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  billing: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  sla_breach: "bg-red-500/10 text-red-600 dark:text-red-400",
  campaign_finished: "bg-pink-500/12 text-pink-600 dark:text-pink-400",
  appointment_booked: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  appointment_cancelled: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  appointment_rescheduled: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  appointment_no_show: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  automation_notice: "bg-orange-500/12 text-orange-600 dark:text-orange-400",
  support_update: "bg-violet-500/12 text-violet-600 dark:text-violet-400",
  flow_failed: "bg-red-500/10 text-red-600 dark:text-red-400",
  handoff_unassigned: "bg-blue-500/12 text-blue-600 dark:text-blue-400",
  incoming_call: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  missed_call: "bg-red-500/10 text-red-600 dark:text-red-400",
  new_message_any: "bg-blue-500/12 text-blue-600 dark:text-blue-400",
  new_lead: "bg-blue-500/12 text-blue-600 dark:text-blue-400",
  template_approved: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  ai_key_failing: "bg-amber-500/14 text-amber-600 dark:text-amber-400",
  automation_summary: "bg-red-500/10 text-red-600 dark:text-red-400",
  task_due: "bg-blue-500/12 text-blue-600 dark:text-blue-400",
  hot_lead: "bg-red-500/10 text-red-600 dark:text-red-400",
};

/** The filter chips: All, Unread, then one per kind of notification. */
export const FILTERS = ["all", "unread", "chats", "bookings", "payments", "alerts"] as const;
/** "archived" (A03) is a list of its own on the Notifications page, not a kind. */
export type Filter = (typeof FILTERS)[number] | "archived";

function kindOf(type: Type): Filter {
  if (type.startsWith("appointment_")) return "bookings";
  if (type === "conversation_assigned" || type === "assigned_message" || type === "mention" || type === "sla_breach"
    || type === "handoff_unassigned"
    || type === "incoming_call" || type === "missed_call"
    || type === "new_message_any" || type === "new_lead" || type === "hot_lead") return "chats";
  if (type === "payment_received" || type === "billing" || (type as string) === "payment_exception") return "payments";
  return "alerts";
}

export function matchesFilter(n: Notification, filter: Filter): boolean {
  if (filter === "all") return true;
  if (filter === "archived") return !!n.archived_at;
  if (filter === "unread") return !n.read_at;
  return kindOf(n.type) === filter;
}

export type Day = "today" | "yesterday" | "earlier";
export function dayOf(iso: string): Day {
  const at = new Date(iso);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (at >= start) return "today";
  start.setDate(start.getDate() - 1);
  return at >= start ? "yesterday" : "earlier";
}

/** Where opening a notification goes; null when it has nowhere to go. */
export function notificationHref(n: Notification): string | null {
  // The server-chosen link wins, but only as a same-origin relative path.
  const link = safeNotificationLink(n.link);
  if (link) return link;
  if (n.conversation_id) return `/inbox?c=${n.conversation_id}`;
  // Number health alerts open the WhatsApp numbers settings.
  if (n.type === "whatsapp_number_health") return "/settings?tab=whatsapp";
  if (n.type === "instagram_account_health") return "/settings?tab=instagram";
  if (n.type === "instagram_post_failed") return "/instagram/posts";
  // Booking alerts carry /appointments?id=<id>; without it, open the schedule.
  if (n.type.startsWith("appointment_")) return "/appointments";
  return null;
}
