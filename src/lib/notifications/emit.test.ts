import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  create: vi.fn(async () => ({ inApp: ['u'], emailQueued: [] as string[] })),
  answers: [] as unknown[][],
  queries: [] as { sql: string; values: unknown[] }[],
  failTenant: false,
}));
vi.mock('@/lib/inbox/notify', async (original) => ({ ...(await original<typeof import('@/lib/inbox/notify')>()), createNotification: h.create }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
const tx = {
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    h.queries.push({ sql: strings.join('?'), values });
    return 1;
  },
  $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    h.queries.push({ sql: strings.join('?'), values });
    return h.answers.shift() ?? [];
  },
};
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, op: (t: typeof tx) => Promise<unknown>) => {
    if (h.failTenant) throw new Error('database unavailable');
    return op(tx);
  },
}));

import {
  AD_LEAD_ALERT_HOURLY_CAP,
  ASSIGNED_MESSAGE_DEBOUNCE_MINUTES,
  describeFinishedCampaign,
  handoffBodyName,
  notifyAssignedMessage,
  notifyCampaignFinished,
  notifyInboundAlerts,
  notifyInboundAlertsTx,
  notifyNewAdLead,
  notifyTemplateRejected,
} from './emit';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const CONV = '33333333-3333-4333-8333-333333333333';
const CONTACT = '44444444-4444-4444-8444-444444444444';
const MSG = '55555555-5555-4555-8555-555555555555';
const BROADCAST = '66666666-6666-4666-8666-666666666666';
const TEMPLATE = '77777777-7777-4777-8777-777777777777';
const EVENT = '88888888-8888-4888-8888-888888888888';
const input = { accountId: ACCOUNT, conversationId: CONV, contactId: CONTACT, messageId: MSG };

beforeEach(() => {
  vi.clearAllMocks();
  h.answers = [];
  h.queries = [];
  h.failTenant = false;
});

describe('notifyAssignedMessage', () => {
  it('does nothing for an unassigned conversation', async () => {
    h.answers = [[{ assignee: null }]];
    await notifyAssignedMessage(tx as never, input);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.queries).toHaveLength(1);
  });

  it('alerts the assignee with a link and no message content', async () => {
    h.answers = [[{ assignee: AGENT }], []];
    await notifyAssignedMessage(tx as never, input);
    expect(h.create).toHaveBeenCalledWith(tx, {
      accountId: ACCOUNT, userIds: [AGENT], event: 'assigned_message',
      title: 'New message in a conversation assigned to you',
      link: `/inbox?c=${CONV}`, dedupeKey: `assigned-message:${CONV}:${MSG}`,
      conversationId: CONV, contactId: CONTACT,
    });
    const [[, payload]] = h.create.mock.calls as unknown as [[unknown, Record<string, unknown>]];
    expect(payload).not.toHaveProperty('body');
  });

  it('debounces: an alert in the last few minutes (in-app, email or push) suppresses another', async () => {
    h.answers = [[{ assignee: AGENT }], [{ user_id: AGENT }]];
    await notifyAssignedMessage(tx as never, input);
    expect(h.create).not.toHaveBeenCalled();
    const check = h.queries[1];
    expect(check.sql).toContain('FROM notifications');
    expect(check.sql).toContain('FROM notification_email_queue');
    expect(check.sql).toContain('FROM notification_push_queue');
    expect(check.values).toContain(ASSIGNED_MESSAGE_DEBOUNCE_MINUTES);
    expect(check.values).toContainEqual(['assigned_message', 'new_message_any', 'new_lead']);
    expect(check.values).toContain(`/inbox?c=${CONV}`);
  });
});

describe('notifyInboundAlerts (v1.1-l)', () => {
  const alert = { ...input, isFirstInboundMessage: true };
  afterEach(() => vi.unstubAllEnvs());

  it.each(['', 'false', '1', 'TRUE'])('runs no query while the switch is %j', async (value) => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', value);
    h.failTenant = true; // would log if a transaction were opened
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await notifyInboundAlertsTx(tx as never, alert)).toEqual({ inApp: [], emailQueued: [] });
    expect(await notifyInboundAlerts(alert)).toEqual({ inApp: [], emailQueued: [] });
    expect(h.queries).toHaveLength(0);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it.each(['accountId', 'conversationId', 'contactId', 'messageId'])('runs no query for an invalid %s', async (field) => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
    await notifyInboundAlertsTx(tx as never, { ...alert, [field]: 'nope' });
    expect(h.queries).toHaveLength(0);
  });

  it('costs one query and takes no lock when nobody opted in', async () => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
    h.answers = [[]];
    await notifyInboundAlertsTx(tx as never, alert);
    expect(h.queries).toHaveLength(1);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('swallows a failure and logs ids only', async () => {
    vi.stubEnv('NOTIFY_ALL_CHATS_ENABLED', 'true');
    h.failTenant = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(notifyInboundAlerts(alert)).resolves.toEqual({ inApp: [], emailQueued: [] });
    expect(errors.mock.calls).toEqual([['[notifications] inbound alert failed', { accountId: ACCOUNT, conversationId: CONV }]]);
    errors.mockRestore();
  });
});

describe('notifyCampaignFinished', () => {
  const row = { id: BROADCAST, account_id: ACCOUNT, name: 'Diwali', status: 'sent', sent_count: 98, failed_count: 2, total_recipients: 100 };

  it('describes the outcome from counts only', () => {
    expect(describeFinishedCampaign(row)).toEqual({ title: 'Campaign "Diwali" finished', body: '98 sent, 2 failed of 100 recipients.' });
    expect(describeFinishedCampaign({ ...row, status: 'failed', name: '' }).title).toBe('Campaign "Your campaign" failed');
  });

  it('alerts the creator when they are still a member', async () => {
    h.answers = [[{ user_id: AGENT }]];
    await notifyCampaignFinished(row);
    expect(h.create).toHaveBeenCalledWith(tx, expect.objectContaining({
      userIds: [AGENT], event: 'campaign_finished', link: `/broadcasts/${BROADCAST}`, dedupeKey: `campaign-finished:${BROADCAST}:sent`,
    }));
  });

  it('falls back to owners and admins when the creator left', async () => {
    h.answers = [[], [{ user_id: 'admin-1' }, { user_id: 'owner-1' }]];
    await notifyCampaignFinished(row);
    expect(h.queries[1].sql).toContain("role IN ('owner','admin')");
    expect(h.create).toHaveBeenCalledWith(tx, expect.objectContaining({ userIds: ['admin-1', 'owner-1'] }));
  });

  it('never throws, so the finished campaign job is not failed by an alert', async () => {
    h.failTenant = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(notifyCampaignFinished(row)).resolves.toEqual({ inApp: [], emailQueued: [] });
    expect(JSON.stringify(errors.mock.calls)).not.toContain('Diwali');
    errors.mockRestore();
  });
});

describe('notifyTemplateRejected', () => {
  const row = { id: TEMPLATE, account_id: ACCOUNT, name: 'order_update', status: 'REJECTED', rejection_reason: 'INVALID_FORMAT' };

  it('ignores any other status', async () => {
    await notifyTemplateRejected({ ...row, status: 'APPROVED' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('alerts owners and admins once per rejection run', async () => {
    h.answers = [[{ id: EVENT }], [{ user_id: 'admin-1' }]];
    await notifyTemplateRejected(row);
    expect(h.create).toHaveBeenCalledWith(tx, expect.objectContaining({
      userIds: ['admin-1'], event: 'template_rejected', title: 'Template "order_update" was rejected',
      body: "Meta's reason: INVALID_FORMAT", link: '/templates',
      dedupeKey: `template-rejected:${TEMPLATE}:${EVENT}`,
    }));
  });

  it('never throws', async () => {
    h.failTenant = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(notifyTemplateRejected(row)).resolves.toEqual({ inApp: [], emailQueued: [] });
  });
});

describe('notifyNewAdLead', () => {
  const lead = { leadgenId: '999', adName: 'Diwali' };

  it('tells owners and admins once per lead, naming the ad and opening Leads', async () => {
    h.answers = [[{ user_id: 'admin-1' }], [{ used: 0 }]];
    await notifyNewAdLead(tx as never, ACCOUNT, lead);
    expect(h.queries[0].sql).toContain("role IN ('owner','admin')");
    expect(h.create).toHaveBeenCalledWith(tx, {
      accountId: ACCOUNT, userIds: ['admin-1'], event: 'automation_notice', title: 'New lead from the ad "Diwali"',
      body: 'Open Leads to see the answers.', link: '/ads?tab=leads', dedupeKey: 'ad-lead:999',
    });
    h.answers = [[{ user_id: 'admin-1' }], [{ used: 0 }]];
    await notifyNewAdLead(tx as never, ACCOUNT, { ...lead, adName: null });
    expect(h.create).toHaveBeenLastCalledWith(tx, expect.objectContaining({ title: 'New lead from your lead form' }));
  });

  it('stops at the hourly cap', async () => {
    h.answers = [[{ user_id: 'admin-1' }], [{ used: AD_LEAD_ALERT_HOURLY_CAP }]];
    await notifyNewAdLead(tx as never, ACCOUNT, lead);
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe('handoffBodyName', () => {
  const base = { phone: '+91 98765 43210', wa_username: 'shopper_1', wa_user_id: 'IN.12345' };
  it('keeps a real name, trimmed and capped', () => {
    expect(handoffBodyName({ ...base, name: '  Asha Rao ' })).toBe('Asha Rao');
    expect(handoffBodyName({ ...base, name: 'x'.repeat(200) })).toHaveLength(120);
  });
  it('never returns the phone, username or WhatsApp id stored as the name', () => {
    for (const name of [null, '', '  ', '+91 98765 43210', '919876543210', '(987) 654-3210', 'SHOPPER_1', '@shopper_1', 'in.12345']) {
      expect(handoffBodyName({ ...base, name })).toBeNull();
    }
  });
});
