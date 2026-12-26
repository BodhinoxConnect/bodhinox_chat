// The console's phone lines (ca3-b): exact request bodies, the reason, and the status of every refusal of the database. No database.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: vi.fn(async (): Promise<unknown[]> => [{ changed: true, id: 'made' }]) }));
vi.mock('@/lib/db/prisma', () => ({ getPlatformPrisma: () => ({ $queryRaw: h.query }) }));

import { VOICE_LINE_REASONS, type PlatformAdmin } from '@/types/platform';
import { resolveReconciliation } from './billing';
import { changeVoiceDeclaration, changeVoiceLines, setVoiceNumberPrice } from './voice-lines';

const ADMIN: PlatformAdmin = { userId: 'u', sessionId: 's', email: 'ops@example.test', role: 'super_admin', owner: false, accountId: 'own' };
const ID = '11111111-1111-4111-8111-111111111111', REASON = 'Asked for by the customer';
const code = (run: Promise<unknown>) => run.then(() => 'accepted', (e: { code?: string; status?: number }) => `${e.status} ${e.code}`);
const step = { action: 'request', requestId: ID, status: 'needs_customer', reasonCode: 'document_missing', reason: REASON };
const link = { action: 'link', accountId: ID, subaccountId: 'SATEST0001', complianceId: 'c0mpliance-1', reason: REASON };
const declare = { action: 'declare', lineId: ID, declaredOn: '2026-01-05', reference: 'REF-1', reason: REASON };
const withdraw = { action: 'withdraw', lineId: ID, reason: REASON };
const price = { paise: 600, validFrom: null, reason: REASON };
/** What the last SQL call was given. */
const given = () => (h.query.mock.lastCall as unknown[]).slice(1);

beforeEach(() => { h.query.mockClear(); });

describe('changes of phone lines', () => {
  it('take only the exact body, and never go without a reason', async () => {
    const lines = (body: unknown) => code(changeVoiceLines(ADMIN, body)), declaration = (body: unknown) => code(changeVoiceDeclaration(ADMIN, body));
    for (const body of [null, {}, { ...step, requestId: 'x' }, { ...step, status: 'approved' }, { ...step, status: 'connected' }, { ...step, status: 'cancelled' },
      { ...step, reasonCode: 'anything' }, { ...step, reasonCode: undefined }, { ...step, adminEmail: 'evil@example.test' }, { ...link, accountId: 'x' },
      { ...link, complianceId: undefined }, { ...link, subaccountId: 7 }, { ...link, action: 'unlink' }]) expect(await lines(body), JSON.stringify(body)).toBe('400 invalid');
    for (const body of [null, { ...declare, declaredOn: '05.01.2026' }, { ...declare, declaredOn: '0000-01-01' }, { ...declare, reference: '  ' }, { ...declare, reference: 'x'.repeat(121) },
      { ...declare, reference: 'a\u0000b' }, { ...declare, actorIsOwner: true }, { ...withdraw, reference: 'REF-1' }]) expect(await declaration(body), JSON.stringify(body)).toBe('400 invalid');
    for (const reason of ['', ' too short ', 'x'.repeat(501), `${REASON}\u0000`]) {
      for (const body of [step, link]) expect(await lines({ ...body, reason })).toBe('400 reason_required');
      for (const body of [declare, withdraw]) expect(await declaration({ ...body, reason })).toBe('400 reason_required');
      expect(await code(setVoiceNumberPrice(ADMIN, { ...price, reason }))).toBe('400 reason_required');
    }
    for (const id of ['', 'has space', "x';--", 'a\u0000b']) expect(await lines({ ...link, subaccountId: id })).toBe('400 invalid_provider_id');
    expect(h.query).not.toHaveBeenCalled();
  });

  it('pass on what was typed, trimmed, with the session email and whether the session belongs to an owner', async () => {
    for (const reasonCode of VOICE_LINE_REASONS) expect(await code(changeVoiceLines(ADMIN, { ...step, reasonCode }))).toBe('accepted');
    await changeVoiceLines(ADMIN, { ...step, status: 'checking', reasonCode: null, reason: ` ${REASON} ` });
    expect(given()).toEqual([ID, 'checking', null, ADMIN.email, REASON]);
    await changeVoiceLines(ADMIN, { ...link, subaccountId: ' SATEST0001 ' });
    expect(given()).toEqual([ID, 'SATEST0001', 'c0mpliance-1', ADMIN.email, REASON]);
    await changeVoiceLines(ADMIN, { ...link, subaccountId: null, complianceId: null });
    expect(given()).toEqual([ID, null, null, ADMIN.email, REASON]);
    await changeVoiceDeclaration(ADMIN, declare);
    expect(given()).toEqual([ID, '2026-01-05', 'REF-1', false, ADMIN.email, REASON, false]);
    await changeVoiceDeclaration({ ...ADMIN, owner: true }, withdraw);
    expect(given()).toEqual([ID, null, null, true, ADMIN.email, REASON, true]);
  });

  it('keep every refusal of the database as its own status, also when PostgreSQL stops one of two changes', async () => {
    const refused = (message: string, error: object = {}) => { h.query.mockRejectedValueOnce(Object.assign(new Error(message), error)); };
    for (const [name, status] of Object.entries({ unknown_voice_line_request: 404, invalid_voice_line_request: 400, voice_line_request_move: 409, invalid_provider_id: 400,
      provider_id_in_use: 409, unknown_account: 404, unknown_voice_line: 404, invalid_voice_declaration: 400, voice_declaration_exists: 409, unknown_voice_declaration: 409,
      platform_forbidden: 403, reason_required: 400 })) {
      refused(`Raw query failed. Code: 22023. Message: ERROR: ${name}`);
      expect(await code(changeVoiceLines(ADMIN, step))).toBe(`${status} ${name}`);
    }
    for (const originalCode of ['40P01', '23503']) {
      refused('Raw query failed', { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode } } } });
      expect(await code(changeVoiceDeclaration(ADMIN, declare))).toBe('409 try_again');
      // An item that staff resolve while its workspace is erased.
      refused('Raw query failed', { code: 'P2010', meta: { driverAdapterError: { cause: { originalCode } } } });
      expect(await code(resolveReconciliation(ADMIN, ID, { note: REASON }))).toBe('409 try_again');
    }
    refused('connection lost');
    expect(await code(changeVoiceLines(ADMIN, step))).toBe('undefined undefined');
  });
});
