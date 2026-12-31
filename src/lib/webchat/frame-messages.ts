// V1.2 website chat (v1.2-w4): the client message catalogue of the chat frame. The root layout
// (src/app/layout.tsx) sends the whole ~780 KB catalogue to every page; on /widget/frame/* (the proxy
// marks the request) it sends only these namespaces: the widget's own, plus the ones the components the
// root layout and the error / not-found pages render use (ErrorPages: error.tsx via ErrorState,
// not-found.tsx, global-error.tsx; Staging: the staging ribbon). ThemedToaster uses none.
// The phone app's hand-off page (/m/handoff/*) works the same way with its own namespace: its text never carries the
// catalogue's words about plans and prices.
import { mobileHandoffEnabled } from '@/lib/mobile/config';
import { webchatEnabled } from './config';

export const FRAME_NAMESPACES = ['WebchatWidget', 'ErrorPages', 'Staging'] as const;

export const HANDOFF_NAMESPACES = ['MobileHandoff', 'ErrorPages', 'Staging'] as const;

/** Only `names` of a catalogue (missing ones are left out). */
export function frameMessages<T extends Record<string, unknown>>(all: T, names: readonly string[] = FRAME_NAMESPACES): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const name of names) if (Object.prototype.hasOwnProperty.call(all, name)) out[name] = all[name];
  return out as Partial<T>;
}

/**
 * What the root layout hands NextIntlClientProvider: the frame catalogue only when WEBCHAT_ENABLED is
 * on and the proxy marked the request as an allowed chat frame (x-webchat-frame: 1), the hand-off
 * catalogue only when MOBILE_HANDOFF_ENABLED is on and it marked a hand-off page (handoff); otherwise the
 * full catalogue, exactly as before. The marker is read only while a switch is on, so with both off the
 * layout never touches the request headers (static pages stay static). The proxy drops a client-sent
 * marker on /widget/frame and overwrites it on /m/handoff; one forged on another page only trims that caller's own private, no-store
 * response.
 */
export async function clientMessages<T extends Record<string, unknown>>(all: T,
  readMarker: () => Promise<string | null>): Promise<T | Partial<T>> {
  const webchat = webchatEnabled(), handoff = mobileHandoffEnabled();
  if (!webchat && !handoff) return all;
  const marker = await readMarker();
  if (webchat && marker === '1') return frameMessages(all);
  return handoff && marker === 'handoff' ? frameMessages(all, HANDOFF_NAMESPACES) : all;
}
