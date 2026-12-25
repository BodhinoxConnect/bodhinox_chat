/**
 * The LiveKit address of browser test calls (ca1-e, design 3.9). Pure, with no import, because next.config.ts loads it.
 *
 * One value, NEXT_PUBLIC_VOICE_LIVEKIT_URL, is used by the browser, by connect-src and by the server's own calls to
 * LiveKit, so the three cannot differ. Only the address of ONE LiveKit Cloud project is accepted: a wildcard would allow
 * every LiveKit customer's project as a place to send data. An address of any other shape adds nothing to the policy,
 * so a typing mistake cannot open it.
 */
export const VOICE_LIVEKIT_URL_PATTERN = /^wss:\/\/[a-z0-9-]{1,63}(\.india\.rtc)?\.livekit\.cloud$/;

type Env = Record<string, string | undefined>;

/** The address when it has exactly the accepted shape, else null. Nothing is trimmed or repaired. */
export function voiceLivekitUrl(raw: string | undefined): string | null {
  return typeof raw === 'string' && VOICE_LIVEKIT_URL_PATTERN.test(raw) ? raw : null;
}

/**
 * What connect-src gets: nothing unless NEXT_PUBLIC_VOICE_AGENT_ENABLED is exactly "true" and the address is accepted;
 * else the wss:// address and the same host with https:// (livekit-client also asks https://<host>/settings/regions).
 */
export function voiceConnectSources(env: Env): string[] {
  if (env.NEXT_PUBLIC_VOICE_AGENT_ENABLED !== 'true') return [];
  const url = voiceLivekitUrl(env.NEXT_PUBLIC_VOICE_LIVEKIT_URL);
  return url ? [url, `https://${url.slice('wss://'.length)}`] : [];
}
