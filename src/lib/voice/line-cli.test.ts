// The operator command (ca1-d): its options, its answers, and that no phone number or database text reaches the screen.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { lineCli } from './line-cli';
import { activateVoiceLine, createVoiceLine, pauseVoiceLine, removeVoiceLine, VoiceLineError, VoiceLineStepError } from './lines';

const rows = vi.hoisted(() => ({ lines: [] as unknown[], accounts: [] as string[] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker', getPrisma: () => { throw new Error('not the app role'); }, disconnectDatabases: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: vi.fn(async (ctx: { accountId: string }, fn: (tx: unknown) => unknown, db: unknown) => {
    expect(db).toBe('worker');
    rows.accounts.push(ctx.accountId);
    return fn({ $queryRaw: async () => rows.lines });
  }),
}));
vi.mock('./lines', async (original) => ({
  ...await original<typeof import('./lines')>(), createVoiceLine: vi.fn(), activateVoiceLine: vi.fn(), pauseVoiceLine: vi.fn(), removeVoiceLine: vi.fn(),
}));

const ACCOUNT = '11111111-1111-4111-8111-111111111111', LINE = '22222222-2222-4222-8222-222222222222', AGENT = '33333333-3333-4333-8333-333333333333';
const NUMBER = '918012345678';
const ADD = ['add', '--account', ACCOUNT, '--label', 'Front desk', '--number', `+${NUMBER}`, '--trunk', 'ST_abc'];
const ACTIVATE = ['activate', '--account', ACCOUNT, '--line', LINE, '--agent', AGENT,
  '--direct-sip-refused-at', '2027-03-20T15:04+05:30', '--call-rang-at', '2027-03-20T09:40:10Z'];

async function cli(...argv: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await lineCli(argv, (line) => out.push(line), (line) => err.push(line));
  return { code, out: out.join('\n'), err: err.join('\n') };
}

beforeEach(() => {
  rows.lines = [];
  rows.accounts = [];
  vi.mocked(createVoiceLine).mockResolvedValue({ id: LINE });
  vi.mocked(activateVoiceLine).mockResolvedValue(undefined);
  vi.mocked(pauseVoiceLine).mockResolvedValue(undefined);
  vi.mocked(removeVoiceLine).mockResolvedValue(undefined);
});

describe('voice line command', () => {
  it('lists the lines of one workspace with the last four digits only', async () => {
    rows.lines = [{ id: LINE, label: 'Front desk', status: 'pending', last_four: '5678' }];
    expect(await cli('list', '--account', ACCOUNT)).toEqual({ code: 0, out: `${LINE}  pending  ...5678  Front desk`, err: '' });
    expect(rows.accounts).toEqual([ACCOUNT]);
    rows.lines = [];
    expect((await cli('list', '--account', ACCOUNT)).out).toBe('No lines.');
  });

  it('adds a line without showing its number, and only with a country code', async () => {
    const added = await cli(...ADD);
    expect(added).toMatchObject({ code: 0, err: '' });
    expect(added.out).toContain(LINE);
    expect(added.out).not.toContain(NUMBER);
    expect(createVoiceLine).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, { label: 'Front desk', phoneNumber: NUMBER, sipTrunkId: 'ST_abc' });
    const bare = await cli(...ADD.map((v) => (v === `+${NUMBER}` ? '8012345678' : v)));
    expect(bare).toMatchObject({ code: 1, err: expect.stringContaining('invalid_number') });
    expect(bare.err).not.toContain('8012345678');
    expect(createVoiceLine).toHaveBeenCalledTimes(1);
  });

  it('refuses a trunk id that is not LiveKit\'s, before anything is stored', async () => {
    for (const trunk of ['x', 'PN_abc', 'ST_', 'st_abc', 'ST_ab c']) {
      const wrong = await cli(...ADD.map((v) => (v === 'ST_abc' ? trunk : v)));
      expect(wrong).toMatchObject({ code: 1, out: '', err: expect.stringContaining('invalid_trunk') });
    }
    expect(createVoiceLine).not.toHaveBeenCalled();
  });

  it('activates with both times, read with their zone', async () => {
    expect((await cli(...ACTIVATE)).code).toBe(0);
    expect(activateVoiceLine).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, {
      lineId: LINE, agentId: AGENT, directSipRefusedAt: new Date('2027-03-20T09:34:00Z'), callRangAt: new Date('2027-03-20T09:40:10Z'),
    });
  });

  it('pauses a line', async () => {
    expect((await cli('pause', '--account', ACCOUNT, '--line', LINE)).code).toBe(0);
    expect(pauseVoiceLine).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, LINE);
  });

  it('removes a line, and says why it did not', async () => {
    expect(await cli('remove', '--account', ACCOUNT, '--line', LINE)).toMatchObject({ code: 0, err: '' });
    expect(removeVoiceLine).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, LINE);
    for (const code of ['wrong_status', 'calls_running'] as const) {
      vi.mocked(removeVoiceLine).mockRejectedValueOnce(new VoiceLineStepError(code));
      expect(await cli('remove', '--account', ACCOUNT, '--line', LINE)).toMatchObject({ code: 1, out: '', err: expect.stringContaining(`(${code})`) });
    }
  });

  it.each([
    ['no action', []],
    ['an unknown action', ['delete', '--account', ACCOUNT]],
    ['an inherited name', ['toString']],
    ['a missing option', ACTIVATE.slice(0, -2)],
    ['an empty option', ['pause', '--account', ACCOUNT, '--line', '']],
    ['an option of another action', ['pause', '--account', ACCOUNT, '--line', LINE, '--agent', AGENT]],
    ['an extra word', ['list', '--account', ACCOUNT, 'now']],
    ['an account that is not an id', ['list', '--account', 'ours']],
    ['a removal without its line', ['remove', '--account', ACCOUNT]],
    ['a line that is not an id', ['pause', '--account', ACCOUNT, '--line', '1']],
    ['a time without a zone', ACTIVATE.map((v) => (v === '2027-03-20T09:40:10Z' ? '2027-03-20T09:40' : v))],
    ['a time that does not exist', ACTIVATE.map((v) => (v === '2027-03-20T09:40:10Z' ? '2027-13-20T09:40Z' : v))],
  ])('refuses %s before anything runs', async (_, argv) => {
    expect(await cli(...argv)).toMatchObject({ code: 2, out: '', err: expect.stringMatching(/^Wrong use: /) });
    expect(rows.accounts).toEqual([]);
    for (const step of [createVoiceLine, activateVoiceLine, pauseVoiceLine, removeVoiceLine]) expect(step).not.toHaveBeenCalled();
  });

  it('says why a step was refused, and never prints the text of an unexpected error', async () => {
    vi.mocked(createVoiceLine).mockRejectedValueOnce(new VoiceLineError('already_in_use'));
    expect(await cli(...ADD)).toMatchObject({ code: 1, out: '', err: expect.stringContaining('(already_in_use)') });
    vi.mocked(createVoiceLine).mockRejectedValueOnce(new PlanLimitError('Not in this plan.'));
    expect((await cli(...ADD)).err).toBe('Refused (plan_limit): Not in this plan.');
    vi.mocked(activateVoiceLine).mockRejectedValueOnce(new VoiceLineStepError('no_unanswered_record'));
    expect(await cli(...ACTIVATE)).toMatchObject({ code: 1, out: '', err: expect.stringContaining('(no_unanswered_record)') });
    vi.mocked(activateVoiceLine).mockRejectedValueOnce(new VoiceLineStepError('answered_elsewhere'));
    expect(await cli(...ACTIVATE)).toMatchObject({ code: 1, out: '', err: expect.stringContaining('(answered_elsewhere)') });
    vi.mocked(createVoiceLine).mockRejectedValueOnce(new Error(`Raw query failed: Key (phone_number)=(${NUMBER}) at postgres://user:secret@db`));
    const failed = await cli(...ADD);
    expect(failed.code).toBe(1);
    expect(failed.err).toBe('Failed (Error). Run "list" to see how the line stands.');
  });
});
