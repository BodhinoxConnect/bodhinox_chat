/**
 * Switches of the everyday chat tools (A01), both off unless exactly "true". Client-safe: no imports.
 *
 * INBOX_CHAT_TOOLS_ENABLED (web and worker): star a message, mark a chat unread for yourself, mute a chat. Off: their
 * routes answer 404, the chat list has no new key, and mutes set while it was on hold no alert back.
 * INBOX_FORWARD_ENABLED (web): forward messages to other chats.
 * The browser learns both from the workspace's channel state (channels/workspace.ts: chatTools, forwardMessages).
 */
export function chatToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_CHAT_TOOLS_ENABLED === 'true';
}

export function forwardEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_FORWARD_ENABLED === 'true';
}
