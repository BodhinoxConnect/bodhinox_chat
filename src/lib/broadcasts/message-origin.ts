// Which broadcast a thread message came from. Broadcast sends store
// { broadcast_id, broadcast_name } in messages.interactive_payload (WhatsApp
// template sends and Instagram text sends alike); the thread labels them
// "Broadcast · <name>" the way automation sends read "Automation".
// Client-safe: no server imports.

export interface BroadcastOrigin {
  id: string;
  name: string | null;
}

/** The interactive_payload a broadcast send stores on its message row. */
export function broadcastMessagePayload(broadcastId: string, broadcastName?: string | null, quiet = false): Record<string, string | true> {
  const name = broadcastName?.trim();
  return { broadcast_id: broadcastId, ...(name ? { broadcast_name: name.slice(0, 200) } : {}), ...(quiet ? { quiet: true as const } : {}) };
}

/** A campaign message that leaves its chat where it is in the list until the customer replies (backlog 71). */
export const isQuietCampaignMessage = (payload: unknown): boolean =>
  broadcastOrigin(payload) !== null && (payload as { quiet?: unknown }).quiet === true;

/** The broadcast a stored message came from, or null for any other message. */
export function broadcastOrigin(payload: unknown): BroadcastOrigin | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { broadcast_id: id, broadcast_name: name } = payload as Record<string, unknown>;
  if (typeof id !== 'string' || !id) return null;
  return { id, name: typeof name === 'string' && name.trim() ? name.trim() : null };
}
