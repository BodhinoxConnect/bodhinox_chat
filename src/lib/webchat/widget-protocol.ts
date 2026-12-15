// V1.2 website chat (v1.2-w4): the postMessage protocol between the loader on the customer's page
// (public/widget/v1.js) and the chat frame (/widget/frame/<key>). Pure and import-free: the loader
// bundles it by relative path. Every message is { source:'bodhinox-chat', v:1, type, ... }; a parser
// returns a fresh, typed copy or null (wrong source or version, unknown type, wrong field types,
// over-long strings or out-of-range numbers). Extra fields are dropped, never copied.

export const PROTOCOL_SOURCE = 'bodhinox-chat';
export const PROTOCOL_VERSION = 1;
export const PATH_MAX = 2048;
export const UTM_VALUE_MAX = 200;
export const UNREAD_MAX = 99;

export interface WidgetUtm { source: string | null; medium: string | null; campaign: string | null; term: string | null; content: string | null }

export interface WidgetIdentity { name: string | null; email: string | null; phone: string | null }
export const IDENTITY_MAX = { name: 120, email: 254, phone: 32 } as const;

/** Parent (loader) -> frame. */
export type ParentMessage =
  | { source: typeof PROTOCOL_SOURCE; v: 1; type: 'init'; path: string; utm: WidgetUtm; referrer: string | null; mobile: boolean }
  | { source: typeof PROTOCOL_SOURCE; v: 1; type: 'visibility'; open: boolean }
  /** v1.2-w5: what the host page says about its visitor (BodhinoxChat.identify); only prefills the form. */
  | ({ source: typeof PROTOCOL_SOURCE; v: 1; type: 'identify' } & WidgetIdentity);

/** Frame -> parent (loader). */
export type FrameMessage =
  | { source: typeof PROTOCOL_SOURCE; v: 1; type: 'ready' }
  | { source: typeof PROTOCOL_SOURCE; v: 1; type: 'unread'; count: number }
  | { source: typeof PROTOCOL_SOURCE; v: 1; type: 'close' }
  | { source: typeof PROTOCOL_SOURCE; v: 1; type: 'has_chat'; value: boolean }
  | { source: typeof PROTOCOL_SOURCE; v: 1; type: 'unavailable' };

export const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'] as const;

type Bag = Record<string, unknown>;

function envelope(data: unknown): Bag | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const bag = data as Bag;
  if (Object.getPrototypeOf(bag) !== Object.prototype && Object.getPrototypeOf(bag) !== null) return null;
  if (!own(bag, 'source') || bag.source !== PROTOCOL_SOURCE) return null;
  if (!own(bag, 'v') || bag.v !== PROTOCOL_VERSION) return null;
  if (!own(bag, 'type') || typeof bag.type !== 'string') return null;
  return bag;
}

function own(bag: Bag, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(bag, key);
}

const boundedString = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

function nullableString(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  return boundedString(value, max) ? value : undefined;
}

function parseUtm(value: unknown): WidgetUtm | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const bag = value as Bag;
  const out: Bag = {};
  for (const key of UTM_KEYS) {
    const item = own(bag, key) ? bag[key] : null;
    const parsed = nullableString(item ?? null, UTM_VALUE_MAX);
    if (parsed === undefined) return null;
    out[key] = parsed;
  }
  return out as unknown as WidgetUtm;
}

/** A message the frame may accept from its parent, or null. */
export function parseParentMessage(data: unknown): ParentMessage | null {
  const bag = envelope(data);
  if (!bag) return null;
  if (bag.type === 'visibility') {
    return typeof bag.open === 'boolean' ? { source: PROTOCOL_SOURCE, v: 1, type: 'visibility', open: bag.open } : null;
  }
  if (bag.type === 'init') {
    if (!boundedString(bag.path, PATH_MAX) || !bag.path.startsWith('/')) return null;
    const utm = parseUtm(bag.utm);
    const referrer = nullableString(bag.referrer ?? null, 512);
    if (!utm || referrer === undefined || typeof bag.mobile !== 'boolean') return null;
    return { source: PROTOCOL_SOURCE, v: 1, type: 'init', path: bag.path, utm, referrer, mobile: bag.mobile };
  }
  if (bag.type === 'identify') {
    const name = nullableString(bag.name ?? null, IDENTITY_MAX.name);
    const email = nullableString(bag.email ?? null, IDENTITY_MAX.email);
    const phone = nullableString(bag.phone ?? null, IDENTITY_MAX.phone);
    if (name === undefined || email === undefined || phone === undefined) return null;
    return { source: PROTOCOL_SOURCE, v: 1, type: 'identify', name, email, phone };
  }
  return null;
}

/** A message the loader may accept from the frame, or null. */
export function parseFrameMessage(data: unknown): FrameMessage | null {
  const bag = envelope(data);
  if (!bag) return null;
  switch (bag.type) {
    case 'ready':
    case 'close':
    case 'unavailable':
      return { source: PROTOCOL_SOURCE, v: 1, type: bag.type };
    case 'unread':
      return typeof bag.count === 'number' && Number.isInteger(bag.count) && bag.count >= 0 && bag.count <= UNREAD_MAX
        ? { source: PROTOCOL_SOURCE, v: 1, type: 'unread', count: bag.count } : null;
    case 'has_chat':
      return typeof bag.value === 'boolean' ? { source: PROTOCOL_SOURCE, v: 1, type: 'has_chat', value: bag.value } : null;
    default:
      return null;
  }
}

/** Builds a message with the envelope filled in. */
export function protocolMessage<T extends { type: string }>(body: T): T & { source: typeof PROTOCOL_SOURCE; v: 1 } {
  return { source: PROTOCOL_SOURCE, v: 1, ...body };
}
