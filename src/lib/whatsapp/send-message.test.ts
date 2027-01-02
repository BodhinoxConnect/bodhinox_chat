import { describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';

import {
  sendMessageToConversation,
  SendMessageError,
  type SendMessageParams,
} from './send-message';

// A db that explodes if touched — these tests cover the param
// validation that MUST short-circuit before any query runs.
function noDb(): DataClient {
  return {
    from() {
      throw new Error('db should not be queried for invalid params');
    },
  } as unknown as DataClient;
}

async function expectSendError(
  params: SendMessageParams,
  status: number,
  messageMatch?: RegExp
) {
  await expect(
    sendMessageToConversation(noDb(), 'acct-1', params)
  ).rejects.toBeInstanceOf(SendMessageError);
  await sendMessageToConversation(noDb(), 'acct-1', params).catch(
    (e: SendMessageError) => {
      expect(e.status).toBe(status);
      if (messageMatch) expect(e.message).toMatch(messageMatch);
    }
  );
}

describe('sendMessageToConversation — param validation (pre-DB)', () => {
  const base = { conversationId: 'cv-1' };

  it('requires conversation_id and message_type', async () => {
    await expectSendError({ conversationId: '', messageType: 'text' }, 400);
    await expectSendError({ conversationId: 'cv-1', messageType: '' }, 400);
  });

  it('rejects an unsupported message_type', async () => {
    await expectSendError(
      { ...base, messageType: 'carrier-pigeon' },
      400,
      /Unsupported message_type/
    );
  });

  it('requires content_text for text messages', async () => {
    await expectSendError(
      { ...base, messageType: 'text' },
      400,
      /content_text is required/
    );
  });

  it('requires template_name for template messages', async () => {
    await expectSendError(
      { ...base, messageType: 'template' },
      400,
      /template_name is required/
    );
  });

  it('requires media_url for media kinds', async () => {
    for (const kind of ['image', 'video', 'document', 'audio']) {
      await expectSendError(
        { ...base, messageType: kind },
        400,
        /media_url is required/
      );
    }
  });

  it('rejects an over-long media caption (non-audio)', async () => {
    await expectSendError(
      {
        ...base,
        messageType: 'image',
        mediaUrl: 'https://x/y.jpg',
        contentText: 'a'.repeat(1025),
      },
      400,
      /1024-character limit/
    );
  });

  it('requires a valid interactive payload for interactive messages', async () => {
    // Missing payload entirely.
    await expectSendError(
      { ...base, messageType: 'interactive' },
      400,
      /payload is required/
    );
    // Too many buttons.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [
            { id: 'a', title: 'A' },
            { id: 'b', title: 'B' },
            { id: 'c', title: 'C' },
            { id: 'd', title: 'D' },
          ],
        },
      },
      400,
      /at most 3 buttons/
    );
    // Over-long button title.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [{ id: 'a', title: 'x'.repeat(21) }],
        },
      },
      400,
      /20-character limit/
    );
  });

  it('allows a long "caption" on audio (audio carries none) — so it reaches the DB', async () => {
    // Audio is exempt from the caption cap, so validation passes and we
    // proceed to the conversation lookup — proven by the stub throwing.
    const spy = vi.fn(() => {
      throw new Error('reached DB');
    });
    const db = { from: spy } as unknown as DataClient;
    await expect(
      sendMessageToConversation(db, 'acct-1', {
        ...base,
        messageType: 'audio',
        mediaUrl: 'https://x/y.ogg',
        contentText: 'a'.repeat(2000),
      })
    ).rejects.toThrow('reached DB');
    expect(spy).toHaveBeenCalledWith('conversations');
  });
});

describe('SendMessageError', () => {
  it('carries a machine code and an HTTP status', () => {
    const e = new SendMessageError('meta_error', 'boom', 502);
    expect(e.code).toBe('meta_error');
    expect(e.status).toBe(502);
    expect(e.metaCode).toBeNull();
    expect(e).toBeInstanceOf(Error);
  });

  it('passes on the code of a definite Meta refusal only (v1.3-l)', async () => {
    const meta = await import('@/lib/whatsapp/meta-api');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [thrown, metaCode] of [
      [new meta.MetaApiError('refused', { code: 131047, httpStatus: 400 }), 131047],
      [new meta.MetaApiError('broken', { code: 131000, httpStatus: 500 }), null],
      [new meta.MetaApiError('no code', { httpStatus: 400 }), null],
      [new Error('socket hang up'), null],
    ] as const) {
      vi.mocked(meta.sendTextMessage).mockRejectedValueOnce(thrown);
      await expect(sendMessageToConversation(sendPathDb([], {}), 'acct-1', { conversationId: 'cv-1', messageType: 'text', contentText: 'Hi' }))
        .rejects.toMatchObject({ code: 'meta_error', status: 502, metaCode });
    }
    error.mockRestore();
  });
});

// ============================================================
// Full send path — what actually lands in `messages` (issue #483).
// ============================================================

const sendTemplateMessage = vi.fn(async () => ({ messageId: 'wamid.1' }));

vi.mock('@/lib/storage/server', () => ({ providerMediaUrl: vi.fn(async (_account: string, url: string) => `signed:${url}`) }));

describe('sendMessageToConversation — enriched interactive persistence', () => {
  it('preserves URL action and original media in history while sending a signed native header', async () => {
    const captured: CapturedWrites = {};
    const payload = { kind: 'buttons' as const, body: 'Visit', media: { type: 'image' as const, url: 'https://cdn.test/image.jpg' }, buttons: [{ id: 'link', title: 'Website', action: { type: 'url' as const, url: 'https://example.com' } }] };
    await sendMessageToConversation(sendPathDb([], captured), 'acct-1', { conversationId: 'cv-1', messageType: 'interactive', interactivePayload: payload });
    const { sendInteractiveButtons } = await import('./meta-api');
    expect(sendInteractiveButtons).toHaveBeenLastCalledWith(expect.objectContaining({ media: { type: 'image', url: 'signed:https://cdn.test/image.jpg' }, buttons: payload.buttons }));
    expect(captured.message?.interactive_payload).toEqual(payload);
  });

  it('refuses a button that points at a website chat flow, before anything is sent or stored', async () => {
    const { sendInteractiveButtons } = await import('./meta-api');
    vi.mocked(sendInteractiveButtons).mockClear();
    const send = (targetId: string, captured: CapturedWrites) => sendMessageToConversation(sendPathDb([], captured), 'acct-1', { conversationId: 'cv-1', messageType: 'interactive',
      interactivePayload: { kind: 'buttons', body: 'Pick', buttons: [{ id: 'a', title: 'Start', action: { type: 'flow', targetId } }] } });
    const refused: CapturedWrites = {};
    await expect(send(WEBCHAT_FLOW, refused)).rejects.toMatchObject({ code: 'bad_request', message: 'The selected flow is unavailable or inactive in this workspace.' });
    expect(sendInteractiveButtons).not.toHaveBeenCalled();
    expect(refused.message).toBeUndefined();
    await send('22222222-2222-4222-8222-222222222222', {});
    expect(sendInteractiveButtons).toHaveBeenCalledTimes(1);
  });

  it("marks an API send with sent_via in the stored row only, while the message log is on; every other send is stored as before", async () => {
    vi.stubEnv('MESSAGE_LOG_ENABLED', 'true');
    const meta = await import('./meta-api');
    const buttons = { kind: 'buttons' as const, body: 'Pick', buttons: [{ id: 'a', title: 'A' }] };
    const before = structuredClone(buttons);
    const location = { latitude: 19.1, longitude: 72.2, name: 'Office' };
    const sends = [
      { params: { messageType: 'text', contentText: 'Hi' }, stored: null },
      { params: { messageType: 'template', templateName: 'order_update', templateParams: ['A1', 'Fri'] }, stored: null },
      { params: { messageType: 'interactive', interactivePayload: buttons }, stored: buttons },
      { params: { messageType: 'location', location }, stored: { location } },
    ];
    for (const { params, stored } of sends) {
      const api: CapturedWrites = {}, member: CapturedWrites = {};
      await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], api), 'acct-1', { conversationId: 'cv-1', ...params, source: 'api' });
      await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], member), 'acct-1', { conversationId: 'cv-1', ...params });
      expect(api.message?.interactive_payload, params.messageType).toEqual({ ...stored, sent_via: 'api' });
      expect(member.message?.interactive_payload, params.messageType).toEqual(stored);
      vi.stubEnv('MESSAGE_LOG_ENABLED', '');
      const off: CapturedWrites = {};
      await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], off), 'acct-1', { conversationId: 'cv-1', ...params, source: 'api' });
      expect(off.message?.interactive_payload, params.messageType).toEqual(stored);
      vi.stubEnv('MESSAGE_LOG_ENABLED', 'true');
    }
    vi.unstubAllEnvs();
    expect(buttons).toEqual(before);
    const toMeta = [meta.sendTextMessage, meta.sendInteractiveButtons, meta.sendLocationMessage, sendTemplateMessage].map((fn) => vi.mocked(fn as never as ReturnType<typeof vi.fn>).mock.calls);
    expect(toMeta.every((calls) => calls.length > 0)).toBe(true);
    expect(JSON.stringify(toMeta)).not.toContain('sent_via');
  });

  it('passes linkPreview on only when it is true (A02)', async () => {
    const { sendTextMessage } = await import('./meta-api');
    const send = (extra: { linkPreview?: boolean }) =>
      sendMessageToConversation(sendPathDb([], {}), 'acct-1', { conversationId: 'cv-1', messageType: 'text', contentText: 'Hi', ...extra });
    await send({});
    expect(vi.mocked(sendTextMessage).mock.lastCall![0]).not.toHaveProperty('linkPreview');
    await send({ linkPreview: true });
    expect(vi.mocked(sendTextMessage).mock.lastCall![0]).toMatchObject({ text: 'Hi', linkPreview: true });
  });

  it('pauses automated replies for this conversation before the send (Stage 5: the workspace setting decides how long)', async () => {
    agentPause.calls.length = 0;
    await sendMessageToConversation(sendPathDb([], {}), 'acct-1', { conversationId: 'cv-1', messageType: 'text', contentText: 'Hi' });
    expect(agentPause.calls).toEqual([['acct-1', 'cv-1', null]]);
  });
});

describe('sendMessageToConversation — a message in two parts (backlog 290)', () => {
  const button = { id: 'a', title: 'A' }, place = { type: 'location', latitude: 1, longitude: 2 };
  it.each([
    ['the place went out, the buttons are refused', true, null],
    ['the place itself is refused', false, 131026],
  ] as const)('%s', async (_name, placeSent, metaCode) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const meta = await import('./meta-api') as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const refused = new (await import('./meta-api')).MetaApiError('not possible', { httpStatus: 400, code: 131026 });
    if (placeSent) { meta.sendLocationMessage.mockResolvedValueOnce({ messageId: 'wamid.place' }); meta.sendInteractiveButtons.mockRejectedValueOnce(refused); }
    else meta.sendLocationMessage.mockRejectedValueOnce(refused);
    await expect(sendMessageToConversation(sendPathDb([], {}), 'acct-1', { conversationId: 'cv-1', messageType: 'interactive',
      interactivePayload: { kind: 'buttons', body: 'Pick', media: place, buttons: [button] } as never })).rejects.toMatchObject({ code: 'meta_error', status: 502, metaCode });
    error.mockRestore();
  });
});

describe('sendMessageToConversation — onDispatch (backlog 290)', () => {
  const url = 'https://cdn.test/a.jpg', button = { id: 'a', title: 'A' };
  const contactCards = [{ name: { formatted_name: 'A', first_name: 'A' }, phones: [{ phone: '+15550100' }] }];
  const sends: [string, string, Record<string, unknown>][] = [
    ['sendTextMessage', 'text', { contentText: 'Hi' }],
    ['sendTemplateMessage', 'template', { templateName: 'order_update', templateParams: ['A1', 'Fri'] }],
    ['sendMediaMessage', 'image', { mediaUrl: url }],
    ['sendLocationMessage', 'location', { location: { latitude: 1, longitude: 2 } }],
    ['sendContactsMessage', 'contacts', { contactCards }],
    ['sendInteractiveButtons', 'interactive', { interactivePayload: { kind: 'buttons', body: 'Pick', buttons: [button] } }],
    // The picture goes out as a message of its own, before the list.
    ['sendMediaMessage', 'interactive', { interactivePayload: { kind: 'list', body: 'Pick', button_label: 'Open', media: { type: 'image', url }, sections: [{ rows: [{ id: 'r', title: 'R' }] }] } }],
  ];

  it.each(sends)('runs before Meta is asked (%s, %s)', async (sender, messageType, params) => {
    vi.stubEnv('INBOX_WHATSAPP_EXTRAS_ENABLED', 'true');
    const meta = await import('./meta-api') as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const onDispatch = vi.fn();
    let first: boolean | null = null;
    const answer = async () => { first ??= onDispatch.mock.calls.length > 0; return { messageId: 'wamid.x' }; };
    (sender === 'sendTemplateMessage' ? sendTemplateMessage : meta[sender]).mockImplementationOnce(answer);
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], {}), 'acct-1', { conversationId: 'cv-1', messageType, ...params, onDispatch });
    vi.unstubAllEnvs();
    expect(first).toBe(true);
  });

  it.each([
    ['image', { mediaUrl: url }],
    ['template', { templateName: 'pic' }],
    ['interactive', { interactivePayload: { kind: 'buttons', body: 'Pick', media: { type: 'image', url }, buttons: [button] } }],
  ] as [string, Record<string, unknown>][])('does not run when the file of a %s cannot be read', async (messageType, params) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { providerMediaUrl } = await import('@/lib/storage/server');
    // The links of an interactive message are checked once before the send itself reads the file.
    if (messageType === 'interactive') vi.mocked(providerMediaUrl).mockResolvedValueOnce(url);
    vi.mocked(providerMediaUrl).mockRejectedValueOnce(new Error('storage down'));
    const onDispatch = vi.fn();
    const row = { ...TEMPLATE_ROW, name: 'pic', body_text: 'Hi', header_type: 'image', header_media_url: url };
    await expect(sendMessageToConversation(sendPathDb([row], {}), 'acct-1', { conversationId: 'cv-1', messageType, ...params, onDispatch })).rejects.toMatchObject({ code: 'meta_error', metaCode: null });
    expect(onDispatch).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

// Stub only the senders — the module also exports INTERACTIVE_LIMITS,
// which `interactive.ts` needs for the payload validation covered above.
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text' })),
  sendTemplateMessage: (...args: unknown[]) =>
    (sendTemplateMessage as unknown as (...a: unknown[]) => unknown)(...args),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
  sendContactsMessage: vi.fn(async () => ({ messageId: 'wamid.card' })),
  sendLocationMessage: vi.fn(async () => ({ messageId: 'wamid.loc' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.btn' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list' })),
}));

// Stage 5: the agent-reply pause runs in its own worker transaction (src/lib/inbox/automation-pause.ts).
const agentPause = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('@/lib/inbox/automation-pause', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inbox/automation-pause')>()),
  pauseForAgentReplyNow: vi.fn(async (...args: unknown[]) => { agentPause.calls.push(args); }),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

// Records the best-effort "pause active flow run" write so tests can assert its scope.
const flowRunPause = vi.hoisted(() => ({ calls: [] as Array<{ table: string; patch: Record<string, unknown>; filters: Record<string, unknown> }> }));
vi.mock('@/lib/flows/admin-client', () => ({
  databaseAdmin: () => ({
    from: (table: string) => ({
      update: (patch: Record<string, unknown>) => {
        const call = { table, patch, filters: {} as Record<string, unknown> };
        flowRunPause.calls.push(call);
        const builder = {
          eq: (key: string, value: unknown) => { call.filters[key] = value; return builder; },
          then: (resolve: (r: { error: null }) => unknown) => Promise.resolve({ error: null }).then(resolve),
        };
        return builder;
      },
    }),
  }),
}));

interface CapturedWrites {
  message?: Record<string, unknown>;
  conversation?: Record<string, unknown>;
}

// The latest customer message the 24-hour window check reads; an hour ago unless a test changes it.
const customerWindow = { lastAt: null as string | null, reads: 0 };
const anHourAgo = () => new Date(Date.now() - 3_600_000).toISOString();

/**
 * Data-client fake covering the tables the send path touches. Each table
 * gets a builder that is both chainable and awaitable, so the same
 * object serves `.single()` lookups and the bare `select().eq().eq()`
 * the template resolver uses.
 */
function sendPathDb(
  templateRows: unknown[],
  captured: CapturedWrites,
  contact: Record<string, unknown> = { id: 'ct-1', phone: '+15551234567' },
  numbers: { configs?: Record<string, unknown>[]; conversationConfigId?: string | null } = {}
): DataClient {
  const conversation = {
    id: 'cv-1',
    contact,
    whatsapp_config_id: numbers.conversationConfigId ?? null,
  };
  const configs = numbers.configs ?? [{
    id: 'cfg-1',
    phone_number_id: 'pn-1',
    access_token: 'token',
  }];

  return {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      let columns = '';
      const builder: Record<string, unknown> = {
        select: (cols?: string) => { columns = cols ?? ''; return builder; },
        eq: (field: string, value: unknown) => {
          filters[field] = value;
          return builder;
        },
        insert: (row: Record<string, unknown>) => {
          if (table === 'messages') captured.message = row;
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'conversations') captured.conversation = row;
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => {
          if (table === 'whatsapp_config') {
            return { data: configs.find((c) => c.id === filters.id) ?? null, error: null };
          }
          if (table === 'conversations' && columns === 'last_customer_message_at') {
            customerWindow.reads++;
            const lastAt = customerWindow.lastAt === null ? anHourAgo() : customerWindow.lastAt;
            return { data: { last_customer_message_at: lastAt === 'none' ? null : lastAt }, error: null };
          }
          if (table === 'flows') return { data: { id: filters.id, status: 'active', channel_scope: filters.id === WEBCHAT_FLOW ? 'webchat' : 'whatsapp' }, error: null };
          return { data: null, error: null };
        },
        single: async () => {
          if (table === 'conversations') {
            return { data: conversation, error: null };
          }
          if (table === 'messages') {
            return { data: { id: 'msg-1' }, error: null };
          }
          return { data: null, error: null };
        },
        // Bare-await result: templates and the workspace's numbers.
        then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
          resolve({
            data: table === 'message_templates' ? templateRows : table === 'whatsapp_config' ? configs : [],
            error: null,
          }),
      };
      return builder;
    },
  } as unknown as DataClient;
}

/** The stub's one website chat flow. */
const WEBCHAT_FLOW = '11111111-1111-4111-8111-111111111111';

const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en',
  body_text: 'Your order {{1}} ships on {{2}}',
  created_at: '2026-01-01T00:00:00Z',
};

describe('sendMessageToConversation — template persistence (#483)', () => {
  it('stores the substituted body when the caller sends no text', async () => {
    const captured: CapturedWrites = {};
    const result = await sendMessageToConversation(
      sendPathDb([TEMPLATE_ROW], captured),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );

    expect(result.whatsappMessageId).toBe('wamid.1');
    // Was NULL before the fix — the Inbox rendered an empty bubble.
    expect(captured.message?.content_text).toBe(
      'Your order A123 ships on Friday'
    );
    expect(captured.message?.template_name).toBe('order_update');
    // …and the conversation-list preview reads the body, not '[template]'.
    expect(captured.conversation?.last_message_text).toBe(
      'Your order A123 ships on Friday'
    );
  });

  it('stamps the sending member as sender_id, and leaves a member-less (API) send unattributed', async () => {
    const member: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], member), 'acct-1', {
      conversationId: 'cv-1', messageType: 'template', templateName: 'order_update',
      templateParams: ['A1', 'Fri'], senderId: 'user-7',
    });
    expect(member.message).toMatchObject({ sender_type: 'agent', sender_id: 'user-7' });
    const api: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], api), 'acct-1', {
      conversationId: 'cv-1', messageType: 'template', templateName: 'order_update', templateParams: ['A1', 'Fri'],
    });
    expect(api.message?.sender_id).toBeNull();
  });

  it('reads body values out of the structured params shape too', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateMessageParams: { body: ['B456', 'Monday'] },
    });
    expect(captured.message?.content_text).toBe(
      'Your order B456 ships on Monday'
    );
  });

  it("does not override the composer's pre-rendered text", async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
      contentText: 'rendered by the composer',
    });
    expect(captured.message?.content_text).toBe('rendered by the composer');
  });

  it("sends the local row's language when the caller names none", async () => {
    sendTemplateMessage.mockClear();
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
    });
    // Previously pinned to 'en_US', which matched no row and made Meta
    // reject the send as a missing translation.
    expect(
      (sendTemplateMessage.mock.calls[0] as unknown as [{ language: string }])[0]
        .language
    ).toBe('en');
  });

  it('leaves content_text null when the account has no local template row', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'never_synced',
      templateParams: ['A123'],
    });
    // Nothing to render from — the bubble falls back to the template
    // name rather than inventing a body.
    expect(captured.message?.content_text).toBeNull();
    expect(captured.conversation?.last_message_text).toBe('[template]');
  });
});

// ============================================================
// Business-scoped user IDs (issue #519)
//
// Meta withholds the phone number for a customer who has adopted a
// WhatsApp username, so their contact row carries only `wa_user_id`.
// The send path used to reject those outright with "Contact phone
// number not found" — the business could receive their messages but
// never answer them.
// ============================================================

const BSUID = 'US.13491208655302741918';

describe('sendMessageToConversation — BSUID recipients (#519)', () => {
  it('sends to the BSUID when the contact has no phone number', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, { id: 'ct-1', phone: '', wa_user_id: BSUID }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: BSUID })
    );
  });

  it('still prefers the phone number when the contact has both', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: '+15551234567',
        wa_user_id: BSUID,
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    // Only the phone path supports the trunk-prefix variant retry, so
    // it wins whenever we have a usable number.
    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: '15551234567' })
    );
  });

  it('falls back to the BSUID when the stored phone is unusable', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: 'not-a-number',
        wa_user_id: BSUID,
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: BSUID })
    );
  });

  it('400s when the contact has neither a usable phone nor a BSUID', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, { id: 'ct-1', phone: '' }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toThrow(/no phone number or WhatsApp user ID/);
  });

  it('ignores a wa_user_id that is not BSUID-shaped', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, {
          id: 'ct-1',
          phone: '',
          wa_user_id: 'garbage',
        }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toThrow(/no phone number or WhatsApp user ID/);
  });
});

describe('sendMessageToConversation — agent reply pauses only the replied conversation run', () => {
  it('pauses the active run on the replied conversation, not every run for the contact', async () => {
    flowRunPause.calls.length = 0;
    await sendMessageToConversation(sendPathDb([], {}), 'acct-1', { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' });
    expect(flowRunPause.calls).toEqual([{
      table: 'flow_runs',
      patch: expect.objectContaining({ status: 'paused_by_agent', end_reason: 'agent_replied' }),
      filters: { account_id: 'acct-1', contact_id: 'ct-1', conversation_id: 'cv-1', status: 'active' },
    }]);
  });
});

describe('sendMessageToConversation — two numbers in one workspace', () => {
  const NUMBERS = [
    { id: '11111111-1111-4111-8111-111111111111', phone_number_id: 'pn-default', access_token: 'token', waba_id: 'waba-a', is_default: true, created_at: '2026-01-01T00:00:00Z' },
    { id: '22222222-2222-4222-8222-222222222222', phone_number_id: 'pn-second', access_token: 'token', waba_id: 'waba-b', is_default: false, created_at: '2026-02-01T00:00:00Z' },
  ];

  it("replies from the conversation's number", async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();
    await sendMessageToConversation(
      sendPathDb([], {}, undefined, { configs: NUMBERS, conversationConfigId: NUMBERS[1].id }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );
    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(expect.objectContaining({ phoneNumberId: 'pn-second' }));
  });

  it('falls back to the default number for a legacy conversation without one', async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();
    await sendMessageToConversation(
      sendPathDb([], {}, undefined, { configs: [NUMBERS[1], NUMBERS[0]], conversationConfigId: null }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );
    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(expect.objectContaining({ phoneNumberId: 'pn-default' }));
  });

  it("refuses a template from another number's WABA before calling Meta", async () => {
    vi.mocked(sendTemplateMessage).mockClear();
    const error = await sendMessageToConversation(
      sendPathDb([{ ...TEMPLATE_ROW, waba_id: 'waba-a' }], {}, undefined, { configs: NUMBERS, conversationConfigId: NUMBERS[1].id }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'template', templateName: 'order_update', templateParams: ['A', 'B'] }
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SendMessageError);
    expect((error as SendMessageError).code).toBe('template_wrong_number');
    expect((error as SendMessageError).status).toBe(422);
    expect(vi.mocked(sendTemplateMessage)).not.toHaveBeenCalled();
  });

  it('sends a template from its own WABA', async () => {
    vi.mocked(sendTemplateMessage).mockClear();
    await sendMessageToConversation(
      sendPathDb([{ ...TEMPLATE_ROW, waba_id: 'waba-b' }], {}, undefined, { configs: NUMBERS, conversationConfigId: NUMBERS[1].id }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'template', templateName: 'order_update', templateParams: ['A', 'B'] }
    );
    expect(vi.mocked(sendTemplateMessage)).toHaveBeenCalledWith(expect.objectContaining({ phoneNumberId: 'pn-second' }));
  });

  it('asks which number to use when several exist and none is the default', async () => {
    const error = await sendMessageToConversation(
      sendPathDb([], {}, undefined, { configs: NUMBERS.map((n) => ({ ...n, is_default: false })), conversationConfigId: null }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    ).catch((e: unknown) => e);
    expect((error as SendMessageError).code).toBe('whatsapp_number_unavailable');
    expect((error as SendMessageError).status).toBe(400);
  });
});

describe('sendMessageToConversation — 24-hour customer service window', () => {
  const closedCases: Array<[string, string]> = [
    ['no customer message at all', 'none'],
    ['the last customer message is 25 hours old', new Date(Date.now() - 25 * 3_600_000).toISOString()],
  ];
  for (const [label, lastAt] of closedCases) {
    it(`refuses free-form text with a 409 before pausing the bot or calling Meta when ${label}`, async () => {
      customerWindow.lastAt = lastAt;
      const captured: CapturedWrites = {};
      const { sendTextMessage } = await import('./meta-api');
      vi.mocked(sendTextMessage).mockClear();
      const error = await sendMessageToConversation(sendPathDb([], captured), 'acct-1', { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' })
        .catch((e: unknown) => e);
      customerWindow.lastAt = null;
      expect(error).toBeInstanceOf(SendMessageError);
      expect(error).toMatchObject({ code: 'window_closed', status: 409 });
      expect(sendTextMessage).not.toHaveBeenCalled();
      expect(captured.conversation).toBeUndefined();
      expect(captured.message).toBeUndefined();
    });
  }

  it('refuses interactive and media sends outside the window too', async () => {
    customerWindow.lastAt = 'none';
    try {
      for (const params of [
        { conversationId: 'cv-1', messageType: 'interactive', interactivePayload: { kind: 'buttons' as const, body: 'Pick', buttons: [{ id: 'a', title: 'A' }] } },
        { conversationId: 'cv-1', messageType: 'image', mediaUrl: 'https://cdn.test/a.jpg' },
      ]) {
        await expect(sendMessageToConversation(sendPathDb([], {}), 'acct-1', params)).rejects.toMatchObject({ code: 'window_closed', status: 409 });
      }
    } finally { customerWindow.lastAt = null; }
  });

  it('still sends a template outside the window, without reading it', async () => {
    customerWindow.lastAt = 'none';
    customerWindow.reads = 0;
    try {
      sendTemplateMessage.mockClear();
      await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], {}), 'acct-1', {
        conversationId: 'cv-1', messageType: 'template', templateName: 'order_update', templateParams: ['A1', 'Monday'],
      });
      expect(sendTemplateMessage).toHaveBeenCalledTimes(1);
      expect(customerWindow.reads).toBe(0);
    } finally { customerWindow.lastAt = null; }
  });

  it('sends free-form text inside the window (23 hours after the customer wrote)', async () => {
    customerWindow.lastAt = new Date(Date.now() - 23 * 3_600_000).toISOString();
    try {
      const { sendTextMessage } = await import('./meta-api');
      vi.mocked(sendTextMessage).mockClear();
      await sendMessageToConversation(sendPathDb([], {}), 'acct-1', { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' });
      expect(sendTextMessage).toHaveBeenCalledTimes(1);
    } finally { customerWindow.lastAt = null; }
  });
});

describe('sendMessageToConversation — logs never carry the phone number', () => {
  it('retries a phone variant and corrects the contact without logging the number', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();
    vi.mocked(sendTextMessage).mockRejectedValueOnce(new Error('(#131030) Recipient phone number not in allowed list'));
    const logged: unknown[] = [];
    const spies = (['log', 'warn', 'error', 'info'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(...args); }),
    );
    try {
      await sendMessageToConversation(
        sendPathDb([], captured, { id: 'ct-1', phone: '+15551234567' }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      );
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }

    expect(vi.mocked(sendTextMessage).mock.calls.length).toBeGreaterThan(1);
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.map(String).join(' ')).not.toMatch(/5551234567|555123456/);
  });
});
