/**
 * Backlog 69: an Instagram campaign may send a saved card or button message, or start a flow, instead of a text, and may go out later.
 * The switch and what the campaign pages need (no server imports here); the sending is in ./instagram.
 *
 * INSTAGRAM_CAMPAIGN_CONTENT_ENABLED (web only): exactly "true". There is no build variable: the wizard asks GET
 * /api/broadcasts/personalise. Off: the wizard offers none of it and a create request that names it is refused. A campaign that was
 * made with it on is still sent by the worker, whatever the switch says; pause or cancel it to stop it.
 */
export function campaignInstagramContentEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INSTAGRAM_CAMPAIGN_CONTENT_ENABLED === 'true';
}

/**
 * broadcasts.template_variables: what the campaign sends, as it was when the campaign was made. '$' cannot be part of a variable's
 * name. message_text stays NULL then, so a worker of a release before this one sends nothing and leaves everybody waiting.
 */
export const INSTAGRAM_CONTENT_KEY = '$instagram';

export type StoredInstagramContent =
  | { kind: 'cards' | 'button'; template_id: string; name: string; payload: unknown }
  | { kind: 'flow'; flow_id: string; name: string };

/** What a stored campaign sends instead of a text; null for a text campaign. */
export function storedInstagramContent(variables: unknown): StoredInstagramContent | null {
  const stored = (variables as Record<string, unknown> | null | undefined)?.[INSTAGRAM_CONTENT_KEY] as Partial<Record<string, unknown>> | undefined;
  if (!stored || typeof stored !== 'object' || typeof stored.name !== 'string') return null;
  if (stored.kind === 'flow') return typeof stored.flow_id === 'string' ? { kind: 'flow', flow_id: stored.flow_id, name: stored.name } : null;
  if ((stored.kind !== 'cards' && stored.kind !== 'button') || typeof stored.template_id !== 'string') return null;
  return { kind: stored.kind, template_id: stored.template_id, name: stored.name, payload: stored.payload };
}
