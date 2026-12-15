// v1.2-w4 loader: pure validators for the key, the script's origin and the public config. No DOM.
// Anything that fails here makes the loader render nothing (that is also the switch-off path: the
// config route answers 404 while WEBCHAT_ENABLED is off).

export interface LoaderLabels { open: string; close: string; unread: string; title: string }
export interface LoaderConfig {
  key: string;
  maxMessageLength: number;
  poll: { openMs: number; closedMs: number };
  away: boolean;
  labels: LoaderLabels;
}

const KEY = /^wk_[A-Za-z0-9_-]{24}$/;
const LABEL_MAX = 80;

export function isWidgetKey(value: unknown): value is string {
  return typeof value === 'string' && KEY.test(value);
}

/** The http(s) origin of an absolute script src, else null (relative, javascript:, data: ...). */
export function scriptOrigin(src: unknown): string | null {
  if (typeof src !== 'string' || !/^https?:\/\//i.test(src)) return null;
  try {
    const url = new URL(src);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

const isLabel = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= LABEL_MAX;

/** The GET config body when it is exactly what the loader needs for this key, else null. */
export function parseConfig(body: unknown, key: string): LoaderConfig | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.key !== key) return null;
  if (!isInt(b.max_message_length, 1, 10000)) return null;
  const poll = b.poll as Record<string, unknown> | null;
  if (!poll || typeof poll !== 'object' || !isInt(poll.open_ms, 1000, 120000) || !isInt(poll.closed_ms, 1000, 120000)) return null;
  const labels = b.labels as Record<string, unknown> | null;
  if (!labels || typeof labels !== 'object') return null;
  if (!isLabel(labels.open) || !isLabel(labels.close) || !isLabel(labels.unread) || !isLabel(labels.title)) return null;
  return {
    key,
    maxMessageLength: b.max_message_length,
    poll: { openMs: poll.open_ms, closedMs: poll.closed_ms },
    away: b.away === true,
    labels: { open: labels.open, close: labels.close, unread: labels.unread, title: labels.title },
  };
}

/** The launcher's label for an unread count: the ICU-free "{count}" placeholder is filled in here. */
export function unreadLabel(template: string, count: number): string {
  return template.split('{count}').join(count > 99 ? '99+' : String(count));
}
