// Date helpers for the console's subscription dialog: <input type="date"> values
// (YYYY-MM-DD, the admin's local day) to and from stored ISO timestamps.

const pad = (n: number) => String(n).padStart(2, '0');

/** The local calendar day of an ISO timestamp, as an <input type="date"> value; '' for null. */
export function toDay(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The ISO timestamp to send for a day field: the stored value when the day is unchanged (so an
 * untouched past date is kept as it is), the end of the chosen local day otherwise, null when empty.
 */
export function fromDay(day: string, original: string | null): string | null {
  if (!day) return null;
  if (original && toDay(original) === day) return original;
  return new Date(`${day}T23:59:59`).toISOString();
}

/** `day` (or today when empty or past) plus whole months, clamped to the last day of the target month. */
export function addMonths(day: string, months: number, today: Date = new Date()): string {
  const todayDay = toDay(today.toISOString());
  const base = !day || day < todayDay ? todayDay : day;
  const [y, m, d] = base.split('-').map(Number);
  const target = new Date(y, m - 1 + months, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(Math.min(d, last))}`;
}
