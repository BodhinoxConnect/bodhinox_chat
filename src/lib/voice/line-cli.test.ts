// The operator command (ca1-d): its options, its answers, and that no phone number or database text reaches the screen.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { lineCli } from './line-cli';
import {
  activateVoiceLine, addRequestedVoiceLine, allowVoiceLineForward, changeVoiceLineTrunk, connectVoiceLine, createVoiceLine, pauseVoiceLine, removeVoiceLine,
  setVoiceLineOutboundTrunk, VoiceLineError, VoiceLineStepError,
} from './lines';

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
  addRequestedVoiceLine: vi.fn(), connectVoiceLine: vi.fn(), changeVoiceLineTrunk: vi.fn(), allowVoiceLineForward: vi.fn(), setVoiceLineOutboundTrunk: vi.fn(),
}));

const ACCOUNT = '11111111-1111-4111-8111-111111111111', LINE = '22222222-2222-4222-8222-222222222222', AGENT = '33333333-3333-4333-8333-333333333333';
const NUMBER = '918012345678';
const ADD = ['add', '--account', ACCOUNT, '--label', 'Front desk', '--number', `+${NUMBER}`, '--trunk', 'ST_abc'];
const ACTIVATE = ['activate', '--account', ACCOUNT, '--line', LINE, '--agent', AGENT,
  '--direct-sip-refused-at', '2027-03-20T15:04+05:30', '--call-rang-at', '2027-03-20T09:40:10Z'];
const REQUEST = '44444444-4444-4444-8444-444444444444';
const ADD_REQUESTED = ['add', '--account', ACCOUNT, '--request', REQUEST, '--number', `+${NUMBER}`, '--trunk', 'ST_abc'];
const ALLOW = ['allow-forward', '--account', ACCOUNT, '--line', LINE, '--number', '+919812345678', '--answered-at', '2027-03-20T15:04+05:30'];
const STEPS = [createVoiceLine, activateVoiceLine, pauseVoiceLine, removeVoiceLine, addRequestedVoiceLine, connectVoiceLine, changeVoiceLineTrunk, allowVoiceLineForward, setVoiceLineOutboundTrunk];

async function cli(...argv: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await lineCli(argv, (line) => out.push(line), (line) => err.push(line));
  return { code, out: out.join('\n'), err: err.join('\n') };
}

beforeEach(() => {
  rows.lines = [];
  rows.accounts = [];
  vi.mocked(createVoiceLine).mockResolvedValue({ id: LINE });
  vi.mocked(addRequestedVoiceLine).mockResolvedValue({ id: LINE, status: 'pending' });
  vi.mocked(activateVoiceLine).mockResolvedValue({ rent: null, releaseRequested: false });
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

  it('takes the steps of a customer\'s line (ca3-b), and shows no number', async () => {
    const added = await cli(...ADD_REQUESTED);
    expect(added).toMatchObject({ code: 0, err: '' });
    expect(added.out).toContain(LINE);
    expect(addRequestedVoiceLine).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, { requestId: REQUEST, phoneNumber: NUMBER, sipTrunkId: 'ST_abc' });
    expect(createVoiceLine).not.toHaveBeenCalled();
    const tests = { lineId: LINE, directSipRefusedAt: new Date('2027-03-20T09:34:00Z'), callRangAt: new Date('2027-03-20T09:40:10Z') };
    const connecting = await cli('connect', ...ACTIVATE.slice(1, 5), ...ACTIVATE.slice(7));
    expect(connecting).toMatchObject({ code: 0, err: '' });
    expect(connectVoiceLine).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, tests);
    expect((await cli(...ACTIVATE, '--fallback-heard-at', '2027-03-20T10:00Z')).code).toBe(0);
    expect(activateVoiceLine).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, { ...tests, agentId: AGENT, fallbackHeardAt: new Date('2027-03-20T10:00:00Z') });
    const allowed = await cli(...ALLOW);
    expect(allowed.code).toBe(0);
    expect(allowVoiceLineForward).toHaveBeenLastCalledWith({ accountId: ACCOUNT }, LINE, { number: '919812345678', answeredAt: new Date('2027-03-20T09:34:00Z') });
    expect((await cli('stop-forward', '--account', ACCOUNT, '--line', LINE)).code).toBe(0);
    expect(allowVoiceLineForward).toHaveBeenLastCalledWith({ accountId: ACCOUNT }, LINE, null);
    expect((await cli('trunk', '--account', ACCOUNT, '--line', LINE, '--trunk', 'ST_new')).code).toBe(0);
    expect(changeVoiceLineTrunk).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, LINE, 'ST_new');
    for (const shown of [added.out, connecting.out, allowed.out]) for (const phone of [NUMBER, '9812345678']) expect(shown).not.toContain(phone);
  });

  it('says whether a month was taken', async () => {
    for (const [rent, says] of [['paid', 'A month was taken'], ['none', 'No month was taken: none is due'], ['unpaid', 'No month was taken: the balance'], [null, 'our own line']] as const) {
      vi.mocked(activateVoiceLine).mockResolvedValueOnce({ rent, releaseRequested: false });
      const { out } = await cli(...ACTIVATE);
      expect(out, String(rent)).toContain(says);
      expect(out).not.toContain('give this number back');
    }
  });

  it('says that the owner has asked to give the number back', async () => {
    vi.mocked(activateVoiceLine).mockResolvedValueOnce({ rent: 'paid', releaseRequested: true });
    expect((await cli(...ACTIVATE)).out).toContain('the owner has asked to give this number back');
  });

  it('a repeated add says how the line stands now', async () => {
    for (const [status, says] of [['pending', 'It is pending: every call is refused'], ['paused', 'It is paused'], ['active', 'It is active and takes calls']] as const) {
      vi.mocked(addRequestedVoiceLine).mockResolvedValueOnce({ id: LINE, status });
      const { out } = await cli(...ADD_REQUESTED);
      expect(out).toContain(says);
      expect(out.includes('pending')).toBe(status === 'pending');
    }
  });

  it('names the workspace after a step, or its id when the name cannot be read', async () => {
    rows.lines = [{ name: 'Test "Clinic"\nPune' }];
    expect((await cli('pause', '--account', ACCOUNT, '--line', LINE)).out).toMatch(/^Workspace "Test \\"Clinic\\"\\nPune": Paused\./);
    vi.mocked(withTenant).mockRejectedValueOnce(new Error('gone'));
    expect(await cli('remove', '--account', ACCOUNT, '--line', LINE)).toMatchObject({ code: 0, err: '', out: expect.stringMatching(new RegExp(`^Workspace ${ACCOUNT}: Removed\\.`)) });
  });

  it('says what callers get while a line is paused, with the switch on and off', async () => {
    const pause = async () => (await cli('pause', '--account', ACCOUNT, '--line', LINE)).out;
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    expect(await pause()).toContain('callers hear the message');
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    expect(await pause()).toContain('New calls are refused');
    vi.unstubAllEnvs();
  });

  it('says that Plivo was not asked when our own line is added with the switch off', async () => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    expect((await cli(...ADD)).out).not.toContain('Plivo was not asked');
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    expect((await cli(...ADD)).out).toContain('Plivo was not asked');
    vi.unstubAllEnvs();
  });

  it('names the open request when a customer\'s line is added as our own', async () => {
    vi.mocked(createVoiceLine).mockRejectedValueOnce(new VoiceLineError('request_needed', REQUEST));
    expect(await cli(...ADD)).toMatchObject({ code: 1, out: '', err: expect.stringMatching(new RegExp(`request_needed.*${REQUEST}`)) });
    // Also of a line that was added as our own and is activated now (ca3-d1).
    vi.mocked(activateVoiceLine).mockRejectedValueOnce(new VoiceLineError('request_needed', REQUEST));
    expect(await cli(...ACTIVATE)).toMatchObject({ code: 1, out: '', err: expect.stringMatching(new RegExp(`request_needed.*remove it first.*${REQUEST}`)) });
    vi.mocked(activateVoiceLine).mockRejectedValueOnce(new VoiceLineStepError('number_not_in_main_account'));
    expect(await cli(...ACTIVATE)).toMatchObject({ code: 1, out: '', err: expect.stringMatching(/number_not_in_main_account.*remove it first/) });
    vi.mocked(createVoiceLine).mockRejectedValueOnce(new VoiceLineError('request_needed'));
    expect((await cli(...ADD)).err).not.toContain('Its open request');
  });

  it('refuses a bare staff phone and a trunk that is not LiveKit\'s in the new steps too', async () => {
    expect(await cli(...ALLOW.map((v) => (v === '+919812345678' ? '9812345678' : v)))).toMatchObject({ code: 1, err: expect.stringContaining('(invalid_number)') });
    expect(await cli('trunk', '--account', ACCOUNT, '--line', LINE, '--trunk', 'PN_abc')).toMatchObject({ code: 1, err: expect.stringContaining('(invalid_trunk)') });
    expect(await cli(...ADD_REQUESTED.map((v) => (v === 'ST_abc' ? 'x' : v)))).toMatchObject({ code: 1, err: expect.stringContaining('(invalid_trunk)') });
    for (const step of STEPS) expect(step).not.toHaveBeenCalled();
  });

  it('sets the trunk for calls out, and not the one for calls in (ca3-c)', async () => {
    const set = (...more: string[]) => cli('trunk-out', '--account', ACCOUNT, '--line', LINE, ...more);
    expect(await set('--trunk', 'ST_out')).toMatchObject({ code: 0, err: '', out: expect.stringContaining('It switches nothing on') });
    expect(setVoiceLineOutboundTrunk).toHaveBeenCalledExactlyOnceWith({ accountId: ACCOUNT }, LINE, 'ST_out');
    expect(await set('--trunk', 'PN_abc')).toMatchObject({ code: 1, out: '', err: expect.stringContaining('(invalid_trunk)') });
    expect((await set()).code).toBe(2);
    expect(setVoiceLineOutboundTrunk).toHaveBeenCalledTimes(1);
    expect(changeVoiceLineTrunk).not.toHaveBeenCalled();
    vi.mocked(setVoiceLineOutboundTrunk).mockRejectedValueOnce(new VoiceLineError('already_in_use'));
    expect(await set('--trunk', 'ST_out')).toMatchObject({ code: 1, out: '', err: expect.stringContaining('(already_in_use)') });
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
    ['a label and a request', [...ADD, '--request', REQUEST]],
    ['neither a label nor a request', ADD.filter((v) => v !== '--label' && v !== 'Front desk')],
    ['a request that is not an id', ADD_REQUESTED.map((v) => (v === REQUEST ? '7' : v))],
    ['an empty optional option', [...ACTIVATE, '--fallback-heard-at', '']],
    ['a wrong optional time', [...ACTIVATE, '--fallback-heard-at', '2027-03-20T10:00']],
    ['a connection without its tests', ['connect', '--account', ACCOUNT, '--line', LINE]],
    ['a forward without its test', ALLOW.slice(0, -2)],
    ['a time without a zone', ACTIVATE.map((v) => (v === '2027-03-20T09:40:10Z' ? '2027-03-20T09:40' : v))],
    ['a time that does not exist', ACTIVATE.map((v) => (v === '2027-03-20T09:40:10Z' ? '2027-13-20T09:40Z' : v))],
  ])('refuses %s before anything runs', async (_, argv) => {
    expect(await cli(...argv)).toMatchObject({ code: 2, out: '', err: expect.stringMatching(/^Wrong use: /) });
    expect(rows.accounts).toEqual([]);
    for (const step of STEPS) expect(step).not.toHaveBeenCalled();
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
    for (const [code, says] of [['terms_not_ready', 'VOICE_TERMS_VERSION'], ['terms_not_accepted', 'the owner'], ['sector_not_answered', 'regulated financial sector']] as const) {
      vi.mocked(activateVoiceLine).mockRejectedValueOnce(new VoiceLineStepError(code));
      const { code: exit, err } = await cli(...ACTIVATE);
      expect([exit, err], code).toEqual([1, expect.stringMatching(new RegExp(`^Refused \\(${code}\\): .*${says}.*Nothing was charged\\.$`))]);
    }
    vi.mocked(createVoiceLine).mockRejectedValueOnce(new Error(`Raw query failed: Key (phone_number)=(${NUMBER}) at postgres://user:secret@db`));
    const failed = await cli(...ADD);
    expect(failed.code).toBe(1);
    expect(failed.err).toBe('Failed (Error). Run "list" to see how the line stands.');
  });
});
