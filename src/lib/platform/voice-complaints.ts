// Platform console: complaints about AI calls that reach us (ca3-d1), and the do-not-call entries only our staff can take out. Server only.
// Every rule is in the crm_platform_voice_* functions, which also write both audit rows; here only the shape of a request is checked. The routes
// check the role and the recent MFA first: 'health' to read, 'voice_lines' to change. A phone number goes in and never comes out; never log one.

import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { asciiDigits } from '@/lib/voice/capture-rules';
import { typedDncNumber } from '@/lib/voice/dnc';
import { voiceLinesEnabled } from '@/lib/voice/flag';
import { VOICE_COMPLAINT_KINDS, VOICE_COMPLAINT_RESULTS, VOICE_COMPLAINT_SOURCES, type PlatformAdmin, type PlatformVoiceComplaints } from '@/types/platform';
import { platformVoiceComplaintAdd, platformVoiceComplaintClose, platformVoiceComplaints, platformVoiceDncRemove } from './db';
import { parse, reason, uuid } from './voice-wallet';

const PAGE_SIZE = 50;

/** Query open=1 (only the open ones), page=0.. */
export async function loadVoiceComplaints(params: URLSearchParams): Promise<PlatformVoiceComplaints> {
  const { open, page } = parse(z.object({ open: z.literal('1').nullable(), page: z.string().regex(/^\d{1,4}$/).nullable() }),
    { open: params.get('open'), page: params.get('page') });
  return { linesOn: voiceLinesEnabled(), page: Number(page), pageSize: PAGE_SIZE, ...await platformVoiceComplaints(open === '1', PAGE_SIZE, Number(page) * PAGE_SIZE) };
}

/**
 * What staff typed as the list spells it. Taking one out, the number need not be a whole one: a call can have brought in one that is not. The
 * reason stays in the audit trail, so it may not hold the number; the database checks that too, but knows only the digits 0 to 9.
 */
function listNumber(input: { phone: string; reason: string }, whole: boolean): string {
  const number = typedDncNumber(input.phone, whole);
  if (number === null) throw new AuthError('invalid_phone', 400, 'invalid_phone');
  if (asciiDigits(input.reason).replace(/\D/g, '').includes(number.slice(-8))) throw new AuthError('reason_has_number', 400, 'reason_has_number');
  return number;
}

const phone = z.string().max(40);
/** POST /api/platform/voice/complaints body. phone null: the complaint names no number, so nothing goes on the list. */
const complaintSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('record'), accountId: uuid, kind: z.enum(VOICE_COMPLAINT_KINDS), source: z.enum(VOICE_COMPLAINT_SOURCES), phone: phone.nullable(), reason }),
  z.strictObject({ action: z.literal('allow_number'), accountId: uuid, phone, reason }),
]);

export async function changeVoiceComplaints(admin: PlatformAdmin, body: unknown): Promise<{ id: string } | { changed: boolean }> {
  const input = parse(complaintSchema, body), by = { accountId: input.accountId, adminEmail: admin.email, reason: input.reason };
  if (input.action === 'allow_number') return { changed: await platformVoiceDncRemove({ ...by, phone: listNumber(input, false) }) };
  const { kind, source, phone } = input;
  return { id: await platformVoiceComplaintAdd({ ...by, kind, source, phone: phone === null ? null : listNumber({ ...input, phone }, true) }) };
}

const closeSchema = z.strictObject({ accountId: uuid, result: z.enum(VOICE_COMPLAINT_RESULTS), reason });

export async function closeVoiceComplaint(admin: PlatformAdmin, id: string, body: unknown): Promise<{ changed: boolean }> {
  return { changed: await platformVoiceComplaintClose({ id, ...parse(closeSchema, body), adminEmail: admin.email }) };
}
