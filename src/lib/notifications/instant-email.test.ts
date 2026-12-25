import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  statements: [] as { sql: string; values: unknown[] }[],
}));
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/auth/email', () => ({ authEmailTransport: () => { throw new Error('no transport in this test'); } }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, op: (tx: unknown) => Promise<unknown>) => {
    const record = (result: () => unknown) => async (strings: TemplateStringsArray, ...values: unknown[]) => {
      h.statements.push({ sql: strings.join('?'), values });
      return result();
    };
    return op({ $queryRaw: record(() => h.rows), $executeRaw: record(() => 1) });
  },
}));

import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';
import { DigestDeferredError, type DigestMessage } from './digest';
import { sendInstantAlertEmails } from './instant-email';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ALICE = '22222222-2222-4222-8222-222222222222';
const BOB = '33333333-3333-4333-8333-333333333333';
const now = new Date('2027-02-14T12:00:00Z');
let seq = 0;
const row = (over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, user_id: ALICE, event: 'flow_failed',
  title: 'Flow "Welcome" failed', link: '/flows/1/runs', created_at: new Date(now.getTime() - 1000), address: 'alice@example.test',
  read: false, wants_email: true, mask_phones: false, sent_last_hour: 0, ...over,
});
const bob = { user_id: BOB, address: 'bob@example.test' };
const sender = (fail?: (to: string) => unknown) => {
  const sent: DigestMessage[] = [];
  return { sent, send: async (message: DigestMessage) => {
    const error = fail?.(message.to);
    if (error) throw error;
    sent.push(message);
  } };
};
const updates = (column: string) => h.statements.filter((s) => s.sql.includes(`SET ${column}`));
const ids = (column: string) => updates(column).flatMap((s) => s.values.find(Array.isArray) as string[]);

beforeEach(() => {
  h.rows = [];
  h.statements = [];
  vi.stubEnv('INSTANT_ALERT_EMAIL_ENABLED', 'true');
  vi.stubEnv('SMTP_URL', 'smtp://localhost:1');
  vi.stubEnv('AUTH_EMAIL_FROM', 'noreply@example.test');
  vi.stubEnv('APP_URL', 'https://app.example.test');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('sendInstantAlertEmails (v1.3-a)', () => {
  it.each(['INSTANT_ALERT_EMAIL_ENABLED', 'SMTP_URL'])('touches nothing without %s', async (name) => {
    vi.stubEnv(name, '');
    h.rows = [row()];
    const { send, sent } = sender();
    expect((await sendInstantAlertEmails(ACCOUNT, { send, now })).status).toBe('unconfigured');
    expect(h.statements).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('claims first, then sends one email per member with titles and links only', async () => {
    h.rows = [row({ title: 'Shop +14155550100 was flagged', mask_phones: true }), row(bob), row(bob)];
    const sent: DigestMessage[] = [];
    await sendInstantAlertEmails(ACCOUNT, { now, send: async (message) => {
      expect(ids('sent_at')).toHaveLength(3);
      sent.push(message);
    } });
    expect(sent.map((m) => m.to)).toEqual(['alice@example.test', 'bob@example.test']);
    expect(`${sent[0].subject}${sent[0].text}`).not.toContain('4155550100');
    expect(sent[0].text).toContain('https://app.example.test/flows/1/runs');
    expect(sent[1].subject).toBe('2 urgent alerts in Bodhinox');
    // Bodies are never even read.
    expect(h.statements.map((s) => s.sql).join()).not.toContain('body');
  });

  it('leaves a member at the hourly cap or in quiet hours unclaimed for the digest', async () => {
    const quiet = { quiet_enabled: true, quiet_start: 0, quiet_end: 1439, quiet_time_zone: 'UTC', quiet_allow_mentions: true };
    const ok = row({ ...bob, sent_last_hour: 5 });
    h.rows = [row({ sent_last_hour: 6 }), row({ user_id: '44444444-4444-4444-8444-444444444444', ...quiet }), ok];
    const { send, sent } = sender();
    expect(await sendInstantAlertEmails(ACCOUNT, { send, now })).toEqual({ status: 'done', claimed: 1, sent: 1, deferred: 0 });
    expect(sent.map((m) => m.to)).toEqual(['bob@example.test']);
    expect(ids('sent_at')).toEqual([ok.id]);
  });

  it('claims an alert already read in the app without an email or a cap count', async () => {
    const read = row({ read: true });
    h.rows = [read];
    const { send, sent } = sender();
    await sendInstantAlertEmails(ACCOUNT, { send, now });
    expect(sent).toEqual([]);
    expect(ids('sent_at')).toEqual([read.id]);
    expect(updates('instant_sent_at')).toEqual([]);
  });

  it('releases only a provably undelivered email and fails the job', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alice = row();
    h.rows = [alice, row(bob)];
    const { send, sent } = sender((to) => to.startsWith('alice') && Object.assign(new Error('alice@example.test refused'), { code: 'EAUTH' }));
    await expect(sendInstantAlertEmails(ACCOUNT, { send, now })).rejects.toThrow(DigestDeferredError);
    expect(sent.map((m) => m.to)).toEqual(['bob@example.test']);
    const release = updates('sent_at=NULL, instant_sent_at=NULL');
    expect(release).toHaveLength(1);
    expect(release[0].values).toContainEqual([alice.id]);
    expect(error.mock.calls).toEqual([['[notifications] instant email failed', { userId: ALICE, retry: true }]]);
  });

  it.each(['ETIMEDOUT', 'ECONNECTION'])('keeps an unclear result (%s) claimed and marked, and does not fail the job', async (code) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const alice = row();
    h.rows = [alice];
    const { send } = sender(() => Object.assign(new Error('lost'), { code }));
    expect(await sendInstantAlertEmails(ACCOUNT, { send, now })).toMatchObject({ status: 'done', claimed: 1, sent: 0 });
    expect(h.statements.some((s) => /sent_at=NULL/.test(s.sql))).toBe(false);
    expect(ids('send_unclear_at')).toEqual([alice.id]);
  });

  it('keeps a staging refusal claimed without calling it unclear (fix-c)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.rows = [row()];
    const { send } = sender(() => new StagingSendRefusedError('email'));
    expect(await sendInstantAlertEmails(ACCOUNT, { send, now })).toMatchObject({ status: 'done', claimed: 1, sent: 0 });
    expect(h.statements.some((s) => /send_unclear_at|sent_at=NULL/.test(s.sql))).toBe(false);
  });

  it('claims nothing while the mail server does not answer, and fails the job (fix-c)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.rows = [row()];
    const { send, sent } = sender();
    await expect(sendInstantAlertEmails(ACCOUNT, { send, now, check: async () => { throw Object.assign(new Error('alice@example.test'), { code: 'EAUTH' }); } })).rejects.toThrow(DigestDeferredError);
    expect(sent).toEqual([]);
    expect(h.statements).toEqual([]);
    expect(error.mock.calls).toEqual([['[notifications] instant mail server check failed', { code: 'EAUTH' }]]);
  });

  it('claims an alert whose email was switched off since, without an email or a cap count (fix-c)', async () => {
    const off = row({ wants_email: false });
    h.rows = [off];
    const { send, sent } = sender();
    await sendInstantAlertEmails(ACCOUNT, { send, now });
    expect(sent).toEqual([]);
    expect(ids('sent_at')).toEqual([off.id]);
    expect(updates('instant_sent_at')).toEqual([]);
  });

  it('refuses a malformed account', async () => {
    await expect(sendInstantAlertEmails('x')).rejects.toThrow('Invalid instant email account');
  });
});
