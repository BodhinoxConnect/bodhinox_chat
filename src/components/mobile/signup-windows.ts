// Meta's Embedded Signup windows on the hand-off page, opened as Settings > WhatsApp does. A window answers in two parts:
// a code (FB.login) and, in a message to the page, the number the person picked.
import { loadMetaSdk } from '@/lib/meta-ads/login-popup';
import {
  embeddedSignupLoginOptions, parseEmbeddedSignupMessage, SIGNUP_MESSAGE_WAIT_MS, type EmbeddedSignupEvent, type EmbeddedSignupPublicConfig,
} from '@/lib/whatsapp/embedded-signup';
import { WHATSAPP_GRAPH_VERSION } from '@/lib/whatsapp/graph-version';
import type { HandoffLogin } from './handoff-flow';

/** `coexistence`: the website connects numbers of the WhatsApp Business app, so the person is sent there with one. */
export function signupWindows({ appId, configId, coexistence }: EmbeddedSignupPublicConfig & { coexistence: boolean }) {
  let picked: EmbeddedSignupEvent | null = null;
  let arrived = () => {};
  const load = () => loadMetaSdk(appId, WHATSAPP_GRAPH_VERSION);

  return {
    /** Loads Meta's script early, so a press opens the window at once, and hears the messages. Returns the clean-up. */
    listen(): () => void {
      load().catch(() => undefined);
      const onMessage = (event: MessageEvent) => {
        const parsed = parseEmbeddedSignupMessage(event.origin, event.data);
        if (parsed?.kind !== 'finish' && parsed?.kind !== 'bizApp') return;
        picked = parsed;
        arrived();
      };
      window.addEventListener('message', onMessage);
      return () => window.removeEventListener('message', onMessage);
    },
    async login(): Promise<HandoffLogin> {
      const fb = await load();
      // A number without a code, from a window before this one, must not be paired with this window's code.
      picked = null;
      // Without the WhatsApp Business app path: this page connects only numbers that are not on that app.
      const code = await new Promise<string | undefined>((resolve) => {
        fb.login((response) => resolve(response.authResponse?.code), embeddedSignupLoginOptions(configId, false));
      });
      if (!code) return 'cancelled';
      if (!picked) await new Promise<void>((resolve) => { arrived = resolve; setTimeout(resolve, SIGNUP_MESSAGE_WAIT_MS); });
      const number = picked as EmbeddedSignupEvent | null;
      picked = null;
      if (number?.kind === 'bizApp') return coexistence ? 'bizAppWebsite' : 'bizApp';
      return number?.kind === 'finish' ? { code, waba_id: number.wabaId, phone_number_id: number.phoneNumberId } : 'noNumber';
    },
  };
}
