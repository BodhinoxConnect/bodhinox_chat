import { beforeEach, describe, expect, it, vi } from 'vitest';

// One fake worker transaction: answers by the SQL text, records every statement.
const h = vi.hoisted(() => ({
  conversation: null as null | { id: string; serving: boolean },
  quoted: true,
  object: null as null | { content_type: string; byte_size: number },
  calls: [] as { sql: string; values: unknown[] }[],
}));
const pause = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined));
vi.mock('@/lib/inbox/automation-pause', () => ({ pauseForAgentReply: pause }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown) => {
    const text = (q: { strings?: readonly string[] }) => (q.strings ?? []).join('?');
    const tx = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = text({ strings });
        h.calls.push({ sql, values });
        if (sql.includes('FROM conversations c JOIN web_widgets')) return h.conversation ? [h.conversation] : [];
        if (sql.includes('FROM messages')) return h.quoted ? [{ id: values[2] }] : [];
        if (sql.includes('FROM media_objects')) return h.object ? [h.object] : [];
        if (sql.includes('INSERT INTO messages')) return [{ id: '99999999-9999-4999-8999-999999999999' }];
        throw new Error(`unexpected ${sql}`);
      },
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        h.calls.push({ sql: text({ strings }), values });
        return 1;
      },
    };
    return work(tx);
  },
}));

import {
  sendWebchatFromComposer, WebchatSendError, webchatCaption, webchatMediaKey, webchatMessageKind, webchatReplyText,
} from './composer-send';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT = '77777777-7777-4777-8777-777777777777';
const USER = '22222222-2222-4222-8222-222222222222';
const CONV = '33333333-3333-4333-8333-333333333333';
const ORIGIN = 'https://app.example.com';
const KEY = `account-${ACCOUNT}/chat/photo.png`;
const MEDIA = `/api/media/object?bucket=chat-media&key=${encodeURIComponent(KEY)}`;

const send = (over: Record<string, unknown>) =>
  sendWebchatFromComposer({ accountId: ACCOUNT, userId: USER, conversationId: CONV, messageType: 'text', contentText: 'Hi', ...over }, ORIGIN);
const code = async (p: Promise<unknown>) => {
  try { await p; return 'resolved'; } catch (error) { return error instanceof WebchatSendError ? `${error.code}:${error.status}` : String(error); }
};

beforeEach(() => {
  h.conversation = { id: CONV, serving: true };
  h.quoted = true;
  h.object = { content_type: 'image/png', byte_size: 1000 };
  h.calls = [];
});

describe('website chat composer send helpers (v1.2-w3)', () => {
  it('accepts only text, image and document', () => {
    for (const kind of ['text', 'image', 'document']) expect(webchatMessageKind(kind)).toBe(kind);
    for (const kind of ['template', 'interactive', 'location', 'video', 'audio', 'form', 'ig_template', undefined])
      expect(() => webchatMessageKind(kind)).toThrow(WebchatSendError);
  });

  it('cleans text to 1..4000 characters and a caption to 1024', () => {
    expect(webchatReplyText('  hello  ')).toBe('hello');
    expect(() => webchatReplyText('   ')).toThrow(WebchatSendError);
    expect(() => webchatReplyText('x'.repeat(4001))).toThrow(WebchatSendError);
    expect(webchatReplyText('x'.repeat(4000))).toHaveLength(4000);
    expect(webchatCaption(undefined)).toBeNull();
    expect(webchatCaption('')).toBeNull();
    expect(webchatCaption('  ')).toBeNull();
    expect(webchatCaption('nice')).toBe('nice');
    expect(() => webchatCaption('x'.repeat(1025))).toThrow(WebchatSendError);
    expect(() => webchatCaption(12)).toThrow(WebchatSendError);
  });

  it('takes a media key only from this app\'s media link to this workspace', () => {
    expect(webchatMediaKey(MEDIA, ACCOUNT, ORIGIN)).toBe(KEY);
    expect(webchatMediaKey(`${ORIGIN}${MEDIA}`, ACCOUNT, ORIGIN)).toBe(KEY);
    for (const url of [
      `https://evil.example${MEDIA}`,
      MEDIA.replace('chat-media', 'avatars'),
      `/api/media/other?bucket=chat-media&key=${encodeURIComponent(KEY)}`,
      `${MEDIA}&key=x`,
      `/api/media/object?bucket=chat-media&key=${encodeURIComponent(`account-${OTHER_ACCOUNT}/chat/a.png`)}`,
      `/api/media/object?bucket=chat-media&key=${encodeURIComponent(`account-${ACCOUNT}/../x.png`)}`,
      'https://cdn.example.com/a.png', '', 7, null,
    ]) expect(() => webchatMediaKey(url, ACCOUNT, ORIGIN), String(url)).toThrow(WebchatSendError);
  });
});

describe('sendWebchatFromComposer', () => {
  it('stores a text reply as sent and moves the preview, in one transaction', async () => {
    expect(await send({ contentText: '  Hello  ' })).toEqual({ messageId: '99999999-9999-4999-8999-999999999999' });
    const insert = h.calls.find((c) => c.sql.includes('INSERT INTO messages'))!;
    expect(insert.sql).toContain("'agent'");
    expect(insert.sql).toContain("'sent'");
    expect(insert.values).toEqual([ACCOUNT, CONV, USER, 'text', 'Hello', null, null, null]);
    const update = h.calls.find((c) => c.sql.includes('UPDATE conversations'))!;
    expect(update.values[0]).toBe('Hello');
    expect(h.calls[0].sql).toContain('FOR UPDATE OF c');
    expect(h.calls[0].sql).toContain("c.channel='webchat'");
  });

  it('refuses before any read: other kinds, bad text, foreign media, malformed ids', async () => {
    expect(await code(send({ messageType: 'template' }))).toBe('channel_not_supported:409');
    expect(await code(send({ contentText: '' }))).toBe('invalid_request:400');
    expect(await code(send({ messageType: 'image', mediaUrl: 'https://cdn.example.com/a.png' }))).toBe('unsupported_media:400');
    expect(await code(send({ conversationId: 'nope' }))).toBe('not_found:404');
    expect(await code(send({ replyToMessageId: 'nope' }))).toBe('invalid_request:400');
    expect(h.calls).toHaveLength(0);
  });

  it('refuses an unknown conversation and a widget that is off or deleted', async () => {
    h.conversation = null;
    expect(await code(send({}))).toBe('not_found:404');
    h.conversation = { id: CONV, serving: false };
    expect(await code(send({}))).toBe('widget_off:409');
    expect(h.calls.some((c) => c.sql.includes('INSERT'))).toBe(false);
  });

  it('a quoted message must be in the same conversation', async () => {
    h.quoted = false;
    expect(await code(send({ replyToMessageId: '88888888-8888-4888-8888-888888888888' }))).toBe('invalid_request:400');
  });

  it('stores an image with its caption, or [image] as the preview', async () => {
    await send({ messageType: 'image', mediaUrl: MEDIA, contentText: 'Look' });
    let insert = h.calls.find((c) => c.sql.includes('INSERT INTO messages'))!;
    expect(insert.values.slice(3, 7)).toEqual(['image', 'Look', MEDIA, 'image/png']);
    h.calls = [];
    await send({ messageType: 'image', mediaUrl: MEDIA, contentText: undefined });
    insert = h.calls.find((c) => c.sql.includes('INSERT INTO messages'))!;
    expect(insert.values[4]).toBeNull();
    expect(h.calls.find((c) => c.sql.includes('UPDATE conversations'))!.values[0]).toBe('[image]');
  });

  it('stores a PDF under a cleaned name', async () => {
    h.object = { content_type: 'application/pdf', byte_size: 15 * 1024 * 1024 };
    await send({ messageType: 'document', mediaUrl: MEDIA, filename: '../Quote <final>.pdf' });
    const insert = h.calls.find((c) => c.sql.includes('INSERT INTO messages'))!;
    expect(insert.values.slice(3, 7)).toEqual(['document', 'Quote final.pdf', MEDIA, 'application/pdf']);
  });

  it('refuses a stored object of the wrong type, kind or size, or one that does not exist', async () => {
    h.object = { content_type: 'video/mp4', byte_size: 100 };
    expect(await code(send({ messageType: 'image', mediaUrl: MEDIA }))).toBe('unsupported_media:400');
    h.object = { content_type: 'application/pdf', byte_size: 100 };
    expect(await code(send({ messageType: 'image', mediaUrl: MEDIA }))).toBe('unsupported_media:400');
    h.object = { content_type: 'image/png', byte_size: 6 * 1024 * 1024 };
    expect(await code(send({ messageType: 'image', mediaUrl: MEDIA }))).toBe('unsupported_media:400');
    h.object = null;
    expect(await code(send({ messageType: 'document', mediaUrl: MEDIA }))).toBe('unsupported_media:400');
    expect(h.calls.some((c) => c.sql.includes('INSERT'))).toBe(false);
  });
});

describe('[v1.5-i] a team reply pauses the AI in that chat', () => {
  beforeEach(() => { pause.mockClear(); vi.unstubAllEnvs(); });
  it('pauses in the same transaction while WEBCHAT_AI_ENABLED is on', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    await send({ contentText: 'Hello' });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(pause.mock.calls[0]).toEqual([expect.anything(), ACCOUNT, CONV, USER]);
    vi.unstubAllEnvs();
  });
  it('pauses nothing while it is off, and never on a refused send', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    await send({ contentText: 'Hello' });
    expect(pause).not.toHaveBeenCalled();
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    h.conversation = null;
    expect(await code(send({ contentText: 'Hello' }))).not.toBe('resolved');
    expect(pause).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});
