import { describe, expect, it } from 'vitest';

import {
  BEAT_MS,
  collisionOnSend,
  collisionOnTypingCount,
  GATE_OPEN,
  inboxCollisionEnabled,
  needsCollisionConfirm,
  parsePresenceBody,
  presenceLine,
  shouldPingTyping,
  TYPING_FRESH_SECONDS,
  TYPING_PING_MS,
} from './conversation-presence-shared';

const ID = '7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f';

describe('inboxCollisionEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(inboxCollisionEnabled({ INBOX_COLLISION_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', 'True', '1', 'on', 'yes', ' true', 'true ']) {
      expect(inboxCollisionEnabled({ INBOX_COLLISION_ENABLED: value })).toBe(false);
    }
    expect(inboxCollisionEnabled({})).toBe(false);
  });
});

describe('parsePresenceBody', () => {
  it('accepts the four states with a chat id or null', () => {
    for (const state of ['viewing', 'typing', 'stopped', 'left'] as const) {
      expect(parsePresenceBody({ conversation_id: ID, state })).toEqual({ conversationId: ID, state });
    }
    expect(parsePresenceBody({ conversation_id: null, state: 'viewing' })).toEqual({ conversationId: null, state: 'viewing' });
  });

  it('ignores unknown keys (the member always comes from the session)', () => {
    expect(parsePresenceBody({ conversation_id: ID, state: 'viewing', user_id: 'someone-else' })).toEqual({ conversationId: ID, state: 'viewing' });
  });

  it('passes a non-uuid id string through so the server answers it like a hidden chat', () => {
    expect(parsePresenceBody({ conversation_id: 'not-a-uuid', state: 'viewing' })).toEqual({ conversationId: 'not-a-uuid', state: 'viewing' });
  });

  it.each([
    [null],
    [undefined],
    ['viewing'],
    [42],
    [[ID, 'viewing']],
    [{}],
    [{ conversation_id: ID }],
    [{ conversation_id: ID, state: 'dancing' }],
    [{ conversation_id: ID, state: 1 }],
    [{ conversation_id: 42, state: 'viewing' }],
    [{ conversation_id: { id: ID }, state: 'viewing' }],
    [{ state: 'viewing' }],
  ])('rejects %j', (body) => {
    expect(parsePresenceBody(body)).toBeNull();
  });
});

describe('presenceLine', () => {
  const here = (name: string) => ({ name, typing: false });
  const typing = (name: string) => ({ name, typing: true });

  it('is null when nobody else is here', () => {
    expect(presenceLine([])).toBeNull();
  });

  it('names one, two, or one plus a count', () => {
    expect(presenceLine([here('Priya')])).toEqual({ kind: 'here', names: ['Priya'], extra: 0 });
    expect(presenceLine([here('Priya'), here('Arjun')])).toEqual({ kind: 'here', names: ['Priya', 'Arjun'], extra: 0 });
    expect(presenceLine([here('Priya'), here('Arjun'), here('Meera')])).toEqual({ kind: 'here', names: ['Priya'], extra: 2 });
  });

  it('lets typing members win over viewers', () => {
    expect(presenceLine([here('Priya'), typing('Arjun')])).toEqual({ kind: 'typing', names: ['Arjun'], extra: 0 });
    expect(presenceLine([typing('A'), typing('B'), typing('C'), here('D')])).toEqual({ kind: 'typing', names: ['A'], extra: 2 });
  });

  it('keeps an empty name so the view can say "A teammate"', () => {
    expect(presenceLine([here('')])).toEqual({ kind: 'here', names: [''], extra: 0 });
  });
});

describe('needsCollisionConfirm', () => {
  it('asks only while a teammate is typing and the member has not acknowledged', () => {
    expect(needsCollisionConfirm(0, false)).toBe(false);
    expect(needsCollisionConfirm(1, false)).toBe(true);
    expect(needsCollisionConfirm(3, false)).toBe(true);
    expect(needsCollisionConfirm(1, true)).toBe(false);
  });
});

describe('collision Send gate', () => {
  const on = (typingCount: number, gate = GATE_OPEN, noteMode = false) =>
    collisionOnSend({ enabled: true, noteMode, typingCount, gate });

  it('warns on the first Send while a teammate types, and sends on the second', () => {
    const first = on(1);
    expect(first).toEqual({ send: false, gate: { warn: true } });
    const second = on(1, first.gate);
    expect(second).toEqual({ send: true, gate: GATE_OPEN });
    // After that send the gate is closed again, so the next message warns again.
    expect(on(1, second.gate).send).toBe(false);
  });

  it('"Send anyway" (Send while the warning shows) sends exactly once', () => {
    const shown = on(2).gate;
    const anyway = on(2, shown);
    expect(anyway.send).toBe(true);
    expect(anyway.gate.warn).toBe(false);
  });

  it('never gates internal notes, nobody typing, or the switch off', () => {
    expect(on(3, GATE_OPEN, true)).toEqual({ send: true, gate: GATE_OPEN });
    expect(on(0)).toEqual({ send: true, gate: GATE_OPEN });
    expect(collisionOnSend({ enabled: false, noteMode: false, typingCount: 5, gate: GATE_OPEN }).send).toBe(true);
  });

  it('hides the warning when nobody is typing any more', () => {
    expect(collisionOnTypingCount({ warn: true }, 0)).toEqual(GATE_OPEN);
    expect(collisionOnTypingCount({ warn: true }, 1)).toEqual({ warn: true });
  });
});

describe('timing constants', () => {
  it('keeps a typing mark alive past one beat plus one ping gap', () => {
    expect(TYPING_FRESH_SECONDS * 1000).toBeGreaterThanOrEqual(BEAT_MS + TYPING_PING_MS);
  });
});

describe('shouldPingTyping', () => {
  it('allows one ping per TYPING_PING_MS', () => {
    expect(shouldPingTyping(0, 10_000)).toBe(true);
    expect(shouldPingTyping(10_000, 10_000 + TYPING_PING_MS - 1)).toBe(false);
    expect(shouldPingTyping(10_000, 10_000 + TYPING_PING_MS)).toBe(true);
  });
});
