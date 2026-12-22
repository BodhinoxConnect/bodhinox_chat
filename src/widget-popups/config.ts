// v2.2-f pop-up script: pure validators for the list of pop-ups. No DOM. Anything malformed means no pop-up.
import { parsePublicPopups, type PublicPopup } from '../lib/webchat/popups';

export interface PopupLabels { close: string; phone: string; retry: string }
export interface PopupsConfig {
  popups: PublicPopup[];
  labels: PopupLabels;
  /** The widget's own colours; null = the built-in ones. */
  color: string | null;
  onColor: string | null;
}

const COLOR = /^#[0-9a-f]{6}$/;

/** The GET popups body when it has at least one usable pop-up and every label, else null. */
export function parsePopupsConfig(body: unknown): PopupsConfig | null {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const l = (b.labels && typeof b.labels === 'object' ? b.labels : {}) as Record<string, unknown>;
  const label = (v: unknown) => (typeof v === 'string' ? v.slice(0, 200) : '');
  const labels = { close: label(l.close), phone: label(l.phone), retry: label(l.retry) };
  const popups = parsePublicPopups(b.popups);
  if (!popups.length || !labels.close || !labels.phone || !labels.retry) return null;
  const colored = COLOR.test(label(b.color)) && COLOR.test(label(b.on_color));
  return { popups, labels, color: colored ? label(b.color) : null, onColor: colored ? label(b.on_color) : null };
}

/** The only address the button may open. */
export const isWhatsAppUrl = (url: unknown): url is string => typeof url === 'string' && url.startsWith('https://wa.me/');
