// Instagram Phase 2 parity: the app-reply pause check's contract (the SQL is
// covered in echo-pause.integration.test.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ config: {} as object | null, tenant: vi.fn() }));
vi.mock('./config', () => ({ instagramConfig: () => h.config }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.tenant }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));

import { PAUSE_MINUTES_CHOICES } from '@/lib/flows/types';
import { APP_REPLY_PAUSE_MINUTES, ECHO_PAUSE_CHECK_DELAY_MS, echoPauseDedupeKey, queueEchoPauseCheck, runEchoPauseCheck } from './echo-pause';
import { handleInstagramJob, INSTAGRAM_ECHO_PAUSE_JOB } from './jobs';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const CONVERSATION = '00000000-0000-4000-8000-000000000002';

beforeEach(() => { vi.clearAllMocks(); h.config = {}; });

describe('Instagram app-reply pause', () => {
  it('uses one of the inbox pause lengths and waits long enough for our own senders', () => {
    expect(PAUSE_MINUTES_CHOICES).toContain(APP_REPLY_PAUSE_MINUTES);
    expect(ECHO_PAUSE_CHECK_DELAY_MS).toBeGreaterThanOrEqual(10_000);
    expect(echoPauseDedupeKey(CONVERSATION, 'mid.1')).toBe(`igechopause:${CONVERSATION}:mid.1`);
  });

  it('queues the check in the caller transaction, delayed, with a dedupe key that makes a replay a no-op', async () => {
    const executeRaw = vi.fn(async () => 1);
    const now = new Date('2026-12-06T10:00:00Z');
    await queueEchoPauseCheck({ $executeRaw: executeRaw } as never, ACCOUNT, CONVERSATION, 'mid.1', now);
    const [strings, ...values] = executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    expect(strings.join('?')).toContain('ON CONFLICT(dedupe_key) DO NOTHING');
    expect(values).toEqual([INSTAGRAM_ECHO_PAUSE_JOB, ACCOUNT, JSON.stringify({ accountId: ACCOUNT, conversationId: CONVERSATION, messageId: 'mid.1' }),
      `igechopause:${CONVERSATION}:mid.1`, new Date(now.getTime() + ECHO_PAUSE_CHECK_DELAY_MS)]);
  });

  it('rejects a malformed job and does nothing while Instagram is off', async () => {
    await expect(runEchoPauseCheck(ACCOUNT, { conversationId: 'x', messageId: 'mid.1' })).rejects.toThrow('Invalid echo pause job');
    await expect(runEchoPauseCheck(ACCOUNT, { conversationId: CONVERSATION, messageId: 'bad mid' })).rejects.toThrow('Invalid echo pause job');
    await expect(runEchoPauseCheck('not-a-uuid', { conversationId: CONVERSATION, messageId: 'mid.1' })).rejects.toThrow('Invalid echo pause job');
    h.config = null;
    expect(await runEchoPauseCheck(ACCOUNT, { conversationId: CONVERSATION, messageId: 'mid.1' })).toBe('disabled');
    expect(h.tenant).not.toHaveBeenCalled();
  });

  it('runs only inside its own workspace: a job naming another workspace is refused', async () => {
    await expect(handleInstagramJob(ACCOUNT, INSTAGRAM_ECHO_PAUSE_JOB,
      { accountId: '00000000-0000-4000-8000-000000000009', conversationId: CONVERSATION, messageId: 'mid.1' }))
      .rejects.toThrow('Instagram job tenant mismatch');
    h.tenant.mockResolvedValueOnce('own_send');
    await handleInstagramJob(ACCOUNT, INSTAGRAM_ECHO_PAUSE_JOB, { accountId: ACCOUNT, conversationId: CONVERSATION, messageId: 'mid.1' });
    expect(h.tenant).toHaveBeenCalledWith({ accountId: ACCOUNT, role: 'owner' }, expect.any(Function), {});
  });
});
