// v1.2-w4 loader: pure validators for the key, the script's origin and the public config. No DOM.
// Anything that fails here makes the loader render nothing (that is also the switch-off path: the
// config route answers 404 while WEBCHAT_ENABLED is off).

import { parsePublicDisplay, type PublicDisplay } from '../lib/webchat/display-rules';

export interface LoaderLabels { open: string; close: string; unread: string; title: string; dismiss: string }
/** v1.2-w6: the launcher's look; color null = the built-in colours, image = a path on the app's origin. */
export interface LauncherLook { color: string | null; onColor: string | null; icon: 'chat' | 'message' | 'help'; image: string | null }
export interface LoaderConfig {
  key: string;
  maxMessageLength: number;
  poll: { openMs: number; closedMs: number };
  away: boolean;
  labels: LoaderLabels;
  launcher: LauncherLook;
  /** v1.2-w7: where, when and how the widget appears; a config without it is the widget as before. */
  display: PublicDisplay;
  /** v2.2-f: the widget has website pop-ups; the loader adds their script. */
  popups: boolean;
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

const COLOR = /^#[0-9a-f]{6}$/;
const isColor = (value: unknown): value is string => typeof value === 'string' && COLOR.test(value);
const ASSET_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Only the look: anything missing or malformed is the built-in launcher, never a reason to render nothing. */
export function parseLauncher(value: unknown, key: string): LauncherLook {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const colored = isColor(v.color) && isColor(v.on_color);
  const prefix = `/api/public/webchat/${key}/asset/`;
  return {
    color: colored ? v.color as string : null, onColor: colored ? v.on_color as string : null,
    icon: v.icon === 'message' || v.icon === 'help' ? v.icon : 'chat',
    image: typeof v.image === 'string' && v.image.startsWith(prefix) && ASSET_ID.test(v.image.slice(prefix.length)) ? v.image : null,
  };
}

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
    labels: { open: labels.open, close: labels.close, unread: labels.unread, title: labels.title,
      dismiss: isLabel(labels.dismiss) ? labels.dismiss : labels.close },
    launcher: parseLauncher(b.launcher, key),
    display: parsePublicDisplay(b.display),
    popups: b.popups === true,
  };
}

/** The launcher's label for an unread count: the ICU-free "{count}" placeholder is filled in here. */
export function unreadLabel(template: string, count: number): string {
  return template.split('{count}').join(count > 99 ? '99+' : String(count));
}
