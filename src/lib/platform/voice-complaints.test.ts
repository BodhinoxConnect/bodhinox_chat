// The console's complaints about AI calls (ca3-d1): exact request bodies, how a number has to be typed, and the status of every refusal of the
// database. The numbers are invented. No database.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: vi.fn(async (): Promise<unknown[]> => [{ changed: true, id: 'made', found: { total: 0, items: [] } }]) }));
vi.mock('@/lib/db/prisma', () => ({ getPlatformPrisma: () => ({ $queryRaw: h.query }) }));

import type { PlatformAdmin } from '@/types/platform';
import { changeVoiceComplaints, closeVoiceComplaint, loadVoiceComplaints } from './voice-complaints';

const ADMIN: PlatformAdmin = { userId: 'u', sessionId: 's', email: 'ops@example.test', role: 'support', owner: false, accountId: 'own' };
const ID = '11111111-1111-4111-8111-111111111111', REASON = 'Written in a letter';
const code = (run: Promise<unknown>) => run.then(() => 'accepted', (e: { code?: string; status?: number; message?: string }) => `${e.status} ${e.code}`);
const complaint = { action: 'record', accountId: ID, kind: 'privacy', source: 'authority', phone: null, reason: REASON };
const allow = { action: 'allow_number', accountId: ID, phone: '+919000012345', reason: REASON };
const closed = { accountId: ID, result: 'solved', reason: REASON };
const change = (body: unknown) => code(changeVoiceComplaints(ADMIN, body)), close = (body: unknown) => code(closeVoiceComplaint(ADMIN, ID, body));
/** What the last SQL call was given. */
const given = () => (h.query.mock.lastCall as unknown[]).slice(1);

beforeEach(() => { h.query.mockClear(); });

describe('complaints in the console', () => {
  it('take only the exact body, and never go without a reason', async () => {
    for (const body of [null, {}, { ...complaint, accountId: 'x' }, { ...complaint, kind: 'rude' }, { ...complaint, source: 'staff' }, { ...complaint, phone: undefined }, { ...complaint, phone: 919000012345 },
      { ...complaint, phone: '+'.repeat(41) }, { ...complaint, call_id: ID }, { ...complaint, words: 'He said' }, { ...allow, phone: null }, { ...allow, kind: 'other' }, { ...allow, action: 'remove' }])
      expect(await change(body), JSON.stringify(body)).toBe('400 invalid');
    for (const body of [null, {}, { ...closed, result: null }, { ...closed, result: 'done' }, { ...closed, accountId: undefined }, { ...closed, id: ID }]) expect(await close(body), JSON.stringify(body)).toBe('400 invalid');
    for (const reason of ['', ' too short ', 'x'.repeat(501), `${REASON}\u0000`]) {
      for (const body of [complaint, allow]) expect(await change({ ...body, reason })).toBe('400 reason_required');
      expect(await close({ ...closed, reason })).toBe('400 reason_required');
    }
    for (const query of ['open=0', 'open=yes', 'page=-1', 'page=1.5', 'page=99999', 'page=']) expect(await code(loadVoiceComplaints(new URLSearchParams(query))), query).toBe('400 invalid');
    expect(h.query).not.toHaveBeenCalled();
  });

  it('a number needs its country code, goes on in the one spelling of the list, and is not in the refusal', async () => {
    for (const [typed, number] of [['+919000012345', '919000012345'], [' +91 90000-12345 ', '919000012345'], ['0091 (0) 90000 12345', '919000012345'], ['+9109000012345', '919000012345'],
      ['+1 202.555.0123', '12025550123'], ['+390346123456', '390346123456'], ['+91 ( 0 ) 90000 12345', '919000012345'], ['+44 20 7946 0958', '442079460958'],
      ['(0044) 20 7946 0958', '442079460958'], ['+91 (080) 4123 4567', '918041234567']]) {
      for (const body of [complaint, allow]) {
        expect(await change({ ...body, phone: typed }), typed).toBe('accepted');
        expect(given(), typed).toContain(number);
      }
    }
    // In the reason it would stay in the audit trail, also in Hindi, Telugu or wide digits.
    h.query.mockClear();
    for (const reason of ['Call 90000 12345 no more', 'Asks for 000-12345 to stop', 'नंबर ९०००० १२३४५ हटाओ', 'నంబర్ ౯౦౦౦౦ ౧౨౩౪౫ తీసేయండి', 'Number ９００００１２３４５ please']) {
      for (const body of [complaint, allow]) expect(await change({ ...body, phone: '+919000012345', reason }), reason).toBe('400 reason_has_number');
    }
    expect(h.query).not.toHaveBeenCalled();
    for (const typed of ['', '9000012345', '09000012345', '919000012345', '+0919000012345', '+91', '+91x9000012345', '++919000012345', '+1234567890123456', '+٩١٩٠٠٠٠١٢٣٤٥', 'hidden', '+44 (0)20 7946 0958', '0044 ( 0 ) 20 7946 0958', '+44 (020) 7946 0958']) {
      for (const body of [complaint, allow]) expect(await change({ ...body, phone: typed }), typed).toBe('400 invalid_phone');
    }
    const refused = await changeVoiceComplaints(ADMIN, { ...allow, phone: '9000012345' }).catch((e: Error) => e);
    expect(JSON.stringify([refused, (refused as Error).message, (refused as Error).stack])).not.toContain('9000012345');
    // A digit too many or too few of an Indian number is a slip. One that a call brought in like this can still be taken out.
    for (const phone of ['+91900001234', '+9190000123456', '+911234567']) expect(await change({ ...complaint, phone }), phone).toBe('400 invalid_phone');
    expect(h.query).not.toHaveBeenCalled();
    expect(await change({ ...allow, phone: '+91900001234' })).toBe('accepted');
  });

  it('pass on what was typed, trimmed, with the session email, and read page by page', async () => {
    await changeVoiceComplaints(ADMIN, { ...complaint, reason: ` ${REASON} ` });
    expect(given()).toEqual([ID, 'privacy', 'authority', null, ADMIN.email, REASON]);
    await closeVoiceComplaint(ADMIN, ID, closed);
    expect(given()).toEqual([ID, ID, 'solved', ADMIN.email, REASON]);
    expect(await loadVoiceComplaints(new URLSearchParams())).toEqual({ linesOn: false, page: 0, pageSize: 50, total: 0, items: [] });
    expect(given()).toEqual([false, 50, 0]);
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    expect(await loadVoiceComplaints(new URLSearchParams('open=1&page=2'))).toMatchObject({ linesOn: true, page: 2 });
    vi.unstubAllEnvs();
    expect(given()).toEqual([true, 50, 100]);
  });

  it('keep every refusal of the database as its own status', async () => {
    for (const [name, status] of Object.entries({ unknown_account: 404, reason_required: 400, reason_has_number: 400, invalid_phone: 400, invalid_voice_complaint: 400,
      unknown_voice_complaint: 404, voice_complaint_closed: 409 })) {
      for (const run of [() => change(complaint), () => change(allow), () => close(closed)]) {
        h.query.mockRejectedValueOnce(new Error(`Raw query failed. Code: 22023. Message: ERROR: ${name}`));
        expect(await run()).toBe(`${status} ${name}`);
      }
    }
    for (const run of [() => change(complaint), () => change(allow), () => close(closed)]) {
      h.query.mockRejectedValueOnce(Object.assign(new Error('Raw query failed'), { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } }));
      expect(await run()).toBe('409 try_again');
    }
  });
});
