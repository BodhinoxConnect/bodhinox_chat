// The hand-over options switch (v1.5-c): AI_FALLBACK_MESSAGE_ENABLED=true on web and worker. Off (unset or anything
// else) an agent's hand-over message and "hand the chat to" choice are hidden, not saved and ignored. Server only.
export function aiFallbackMessageEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_FALLBACK_MESSAGE_ENABLED === 'true';
}
