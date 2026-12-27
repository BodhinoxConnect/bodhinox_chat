// The AI calling switch (ca1-a): VOICE_AGENT_ENABLED=true on the worker, then on web. Off (unset or anything else)
// nothing a customer sees changes. Erasure and retention of voice data run whether it is on or off. voiceAgentEnabled: server only.
export function voiceAgentEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.VOICE_AGENT_ENABLED === 'true';
}

/**
 * The same switch for the screens (ca1-e), fixed when the web app is built. Written out in full: Next only replaces the literal
 * process.env.NEXT_PUBLIC_VOICE_AGENT_ENABLED. It hides or shows screens; every route checks voiceAgentEnabled() itself.
 */
export function voiceAgentPublicEnabled(): boolean {
  return process.env.NEXT_PUBLIC_VOICE_AGENT_ENABLED === 'true';
}

/** ca2-a: reading ended calls for a summary and contact fields. Its own switch, and nothing while AI calling is off. */
export function voiceCaptureEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return voiceAgentEnabled(env) && env.VOICE_CAPTURE_ENABLED === 'true';
}

/** ca2-b: what an agent may do during a call (src/lib/voice/actions). Its own switch, and nothing while AI calling is off. */
export function voiceActionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return voiceAgentEnabled(env) && env.VOICE_ACTIONS_ENABLED === 'true';
}

/**
 * ca3-a: calls are paid from the calling balance (src/lib/voice/wallet). Its own switch, and nothing while AI calling is off. Nothing is charged
 * without a price either: ask walletMinutePrice(). Settling, and money that was paid, never ask this switch.
 */
export function voiceWalletEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return voiceAgentEnabled(env) && env.VOICE_WALLET_ENABLED === 'true';
}

/**
 * ca3-b: phone numbers for other workspaces, their rent, and what a caller hears when no agent can answer. Works on its own: with AI calling off
 * a caller still hears the message. Screens and customer routes need both switches.
 */
export function voiceLinesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.VOICE_LINES_ENABLED === 'true';
}

/** ca3-c: calls the AI makes. Its own switch, and nothing while AI calling or the lines are off. It alone allows no call: ask voiceOutboundCheck(). */
export function voiceOutboundEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return voiceAgentEnabled(env) && voiceLinesEnabled(env) && env.VOICE_OUTBOUND_ENABLED === 'true';
}

/** ca3-c: stops new calls out at once. A stop switch, so the other way round: everything but unset, empty and "false" pauses, a mistyped value too. */
export function voiceDialingPaused(env: Record<string, string | undefined> = process.env): boolean {
  return !['', 'false'].includes(env.VOICE_DIALING_PAUSED ?? '');
}
