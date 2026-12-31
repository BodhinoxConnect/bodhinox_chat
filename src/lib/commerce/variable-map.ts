/** Template variable maps of store messages. Apart from event-rules.ts, so event-followups.ts can use it without an import cycle. */

/** In the map of an SMS rule (v2.3-b): the person's own link to stop SMS, instead of a field of the event. */
export const STOP_LINK_FIELD = 'stop_link';

export const PAYLOAD_FIELD = /^[a-z][a-z0-9_]{0,63}$/;

/** Validates a rule's variable map: {"1": "order_number", …}, indexes 1..20, field names. */
export function isVariableMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([k, v]) => /^([1-9]|1\d|20)$/.test(k) && typeof v === 'string' && PAYLOAD_FIELD.test(v));
}
