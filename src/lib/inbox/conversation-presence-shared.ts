// v1.1-f teammate collision: the switch, constants and pure helpers the route, the server pages and
// the browser all use (no node or prisma imports). While INBOX_COLLISION_ENABLED is anything but
// exactly 'true', POST /api/presence/conversation answers 404 before reading the session, the inbox
// pages never pass the switch to the browser, the presence hook is never mounted and the inbox looks
// and behaves exactly as before.

type Env = Record<string, string | undefined>;

/** Teammate collision is on only when INBOX_COLLISION_ENABLED is exactly 'true'. */
export function inboxCollisionEnabled(env: Env = process.env): boolean {
  return env.INBOX_COLLISION_ENABLED === 'true';
}

/** A member is "here" while their last beat is younger than this (database clock). */
export const VIEWING_FRESH_SECONDS = 20;
/**
 * A member is "typing" while their last typing ping is younger than this (database clock). It must
 * outlive one beat plus one typing-ping gap (8 s + 3 s), so an idle viewer's next beat still sees a
 * single short burst of typing.
 */
export const TYPING_FRESH_SECONDS = 12;
/** The browser beats this often while a tab is visible. */
export const BEAT_MS = 8000;
/** At most one 'typing' ping this often. */
export const TYPING_PING_MS = 3000;
/** The hourly retention sweep removes rows older than this. */
export const STALE_MINUTES = 10;
export const OTHERS_LIMIT = 10;
export const BUSY_LIMIT = 200;
export const PRESENCE_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

export type PresenceState = 'viewing' | 'typing' | 'stopped' | 'left';
export interface PresenceOther {
  name: string;
  typing: boolean;
}
export interface PresenceResponse {
  others: PresenceOther[];
  busy: string[];
}
export interface PresenceInput {
  conversationId: string | null;
  state: PresenceState;
}

const STATES: readonly PresenceState[] = ['viewing', 'typing', 'stopped', 'left'];

/**
 * { conversation_id: string | null, state } or null when the shape is wrong. Unknown keys are
 * ignored (the member always comes from the session). A conversation_id string that is not a uuid is
 * passed through so the server answers it exactly like a hidden chat (404).
 */
export function parsePresenceBody(body: unknown): PresenceInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { conversation_id: id, state } = body as Record<string, unknown>;
  if (typeof state !== 'string' || !STATES.includes(state as PresenceState)) return null;
  if (id !== null && typeof id !== 'string') return null;
  return { conversationId: id, state: state as PresenceState };
}

export interface PresenceLine {
  kind: 'typing' | 'here';
  /** At most two names; an empty name means "a teammate". */
  names: string[];
  /** How many more beyond the names (only when there are three or more). */
  extra: number;
}

/** The one-line summary: typing members win over viewers; at most two names plus a count. */
export function presenceLine(others: readonly PresenceOther[]): PresenceLine | null {
  if (others.length === 0) return null;
  const typing = others.filter((o) => o.typing);
  const group = typing.length > 0 ? typing : others;
  const kind = typing.length > 0 ? 'typing' : 'here';
  if (group.length <= 2) return { kind, names: group.map((o) => o.name), extra: 0 };
  return { kind, names: [group[0].name], extra: group.length - 1 };
}

/** The Send warning shows while a teammate is typing and the member has not said "Send anyway". */
export function needsCollisionConfirm(typingCount: number, acknowledged: boolean): boolean {
  return typingCount > 0 && !acknowledged;
}

/** The composer's Send gate: whether the "a teammate is typing" warning is showing. */
export interface CollisionGate {
  warn: boolean;
}
export const GATE_OPEN: CollisionGate = { warn: false };

/**
 * What a Send press does. Without the collision prop (switch off) and for internal notes it always
 * sends and leaves the gate alone. With a teammate typing, the first press shows the warning and does
 * not send; a second press (or "Send anyway") while it shows sends. A send resets the gate.
 */
export function collisionOnSend(input: {
  enabled: boolean;
  noteMode: boolean;
  typingCount: number;
  gate: CollisionGate;
}): { send: boolean; gate: CollisionGate } {
  const { enabled, noteMode, typingCount, gate } = input;
  if (!enabled || noteMode) return { send: true, gate };
  if (needsCollisionConfirm(typingCount, gate.warn)) return { send: false, gate: { warn: true } };
  return { send: true, gate: GATE_OPEN };
}

/** The gate after the typing count changes: nobody typing any more hides the warning. */
export function collisionOnTypingCount(gate: CollisionGate, typingCount: number): CollisionGate {
  return typingCount === 0 ? GATE_OPEN : gate;
}

/** True when a new 'typing' ping may be sent (at most one per TYPING_PING_MS). */
export function shouldPingTyping(lastPingAt: number, now: number): boolean {
  return now - lastPingAt >= TYPING_PING_MS;
}
