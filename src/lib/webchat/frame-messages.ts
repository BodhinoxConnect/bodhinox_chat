// V1.2 website chat (v1.2-w4): the client message catalogue of the chat frame. The root layout
// (src/app/layout.tsx) sends the whole ~780 KB catalogue to every page; on /widget/frame/* (the proxy
// marks the request) it sends only these namespaces: the widget's own, plus the ones the components the
// root layout and the error / not-found pages render use (ErrorPages: error.tsx via ErrorState,
// not-found.tsx, global-error.tsx; Staging: the staging ribbon). ThemedToaster uses none.
import { webchatEnabled } from './config';

export const FRAME_NAMESPACES = ['WebchatWidget', 'ErrorPages', 'Staging'] as const;

/** Only FRAME_NAMESPACES of a catalogue (missing ones are left out). */
export function frameMessages<T extends Record<string, unknown>>(all: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const name of FRAME_NAMESPACES) if (Object.prototype.hasOwnProperty.call(all, name)) out[name] = all[name];
  return out as Partial<T>;
}

/**
 * What the root layout hands NextIntlClientProvider: the frame catalogue only when WEBCHAT_ENABLED is
 * on and the proxy marked the request as an allowed chat frame (x-webchat-frame: 1); otherwise the
 * full catalogue, exactly as before. The marker is read only while the switch is on, so with it off the
 * layout never touches the request headers (static pages stay static). The proxy drops a client-sent
 * marker on /widget/frame; one forged on another page only trims that caller's own private, no-store
 * response.
 */
export async function clientMessages<T extends Record<string, unknown>>(all: T,
  readMarker: () => Promise<string | null>): Promise<T | Partial<T>> {
  if (!webchatEnabled()) return all;
  return (await readMarker()) === '1' ? frameMessages(all) : all;
}
