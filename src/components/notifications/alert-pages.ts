// The Notifications page while the A03 switch is on: alerts in steps of 50, by created_at then id, so an alert is never
// left out or shown twice, also when several came in the same moment.

import type { Notification } from "@/types";

export const ALERT_STEP = 50;
/** The data client has no "is not null": a time after this one is any time. */
export const ANY_TIME = "1970-01-01T00:00:00Z";

/** "all": as without the switch. "active": not archived. */
export type AlertView = "all" | "active" | "archived";
export type AlertCursor = Pick<Notification, "id" | "created_at">;
export type AlertEvent = { eventType: string; new?: unknown; old?: unknown };

/** The `.or()` filter for the alerts after the last one of a page. */
export const olderThan = ({ id, created_at }: AlertCursor): string =>
  `created_at.lt.${created_at},and(created_at.eq.${created_at},id.lt.${id})`;

/** One row more than the page is asked for: it only says that there are older ones. */
export function takePage(rows: Notification[], size: number): { rows: Notification[]; next: AlertCursor | null } {
  const page = rows.slice(0, size);
  return { rows: page, next: rows.length > size ? page[page.length - 1] : null };
}

/** PostgreSQL keeps microseconds, Date only milliseconds. */
function micros(iso: string): number {
  const fraction = /\.(\d+)/.exec(iso)?.[1] ?? "";
  return Math.floor(Date.parse(iso) / 1000) * 1e6 + Number(fraction.padEnd(6, "0").slice(0, 6));
}
/** Newest first, as the database sorts. */
const compare = (a: AlertCursor, b: AlertCursor): number =>
  micros(b.created_at) - micros(a.created_at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Adds alerts at their place; one that is there already is replaced. */
export function mergeAlerts(rows: Notification[], added: Notification[]): Notification[] {
  const ids = new Set(added.map((n) => n.id));
  return [...rows.filter((n) => !ids.has(n.id)), ...added].sort(compare);
}

/** A live change on the alerts on screen. One older than the last page read comes with "Show older". */
export function applyAlertEvent(rows: Notification[], event: AlertEvent, view: AlertView, next: AlertCursor | null): Notification[] {
  if (event.eventType === "DELETE") return rows.filter((n) => n.id !== (event.old as Partial<Notification>).id);
  const row = event.new as Notification;
  const known = rows.some((n) => n.id === row.id);
  if (event.eventType === "INSERT") return known || view === "archived" ? rows : mergeAlerts(rows, [row]);
  if (view === "active" && row.archived_at) return rows.filter((n) => n.id !== row.id);
  if (known) return rows.map((n) => (n.id === row.id ? { ...n, ...row } : n));
  if (view !== "archived" || !row.archived_at || (next && compare(row, next) > 0)) return rows;
  return mergeAlerts(rows, [row]);
}
