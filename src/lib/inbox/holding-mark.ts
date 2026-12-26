/**
 * A04 (237): the holding reply is stored as a bot message with interactive_payload.holding = true. The customer still waits, so
 * whatever asks who wrote last leaves it out. SQL text for the message row aliased `alias`; the browser cannot write messages.
 */
export const HOLDING_MARK = { holding: true } as const;

export function notHolding(alias: string): string {
  if (!/^[a-z_]+$/.test(alias)) throw new Error('Invalid SQL alias');
  return `(${alias}.interactive_payload->'holding') IS DISTINCT FROM 'true'::jsonb`;
}
