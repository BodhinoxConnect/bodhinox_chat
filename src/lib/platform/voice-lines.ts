// Platform console: phone lines of other workspaces (ca3-b): the requests and their steps, the link to the phone company, the declaration for
// outgoing calls, and the rent price of a number. Server only. Every rule is in the crm_platform_voice_* functions, which also write both audit
// rows; here only the shape of a request is checked. The routes check the role and the recent MFA first: 'voice_lines' (steps and link),
// 'voice_declaration' (super admins only, checked again in the database) and 'billing' (the price).

import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { voiceLinesEnabled, voiceWalletEnabled } from '@/lib/voice/flag';
import { VOICE_LINE_REASONS, VOICE_LINE_STAFF_STEPS, type PlatformAdmin, type PlatformVoiceLines, type PlatformVoicePrices } from '@/types/platform';
import { platformVoiceDeclarationSet, platformVoiceLineRequestSet, platformVoiceLines, platformVoiceNumberPrices, platformVoiceNumberPriceSet,
  platformVoiceProviderLink } from './db';
import { parse, priceSchema, reason, uuid } from './voice-wallet';

export async function loadVoiceLines(): Promise<PlatformVoiceLines> {
  return { linesOn: voiceLinesEnabled(), ...await platformVoiceLines() };
}

const providerId = z.string().trim().max(200).nullable();
/** POST /api/platform/voice/lines body. Both provider ids null undoes the link. */
const lineSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('request'), requestId: uuid, status: z.enum(VOICE_LINE_STAFF_STEPS), reasonCode: z.enum(VOICE_LINE_REASONS).nullable(), reason }),
  z.strictObject({ action: z.literal('link'), accountId: uuid, subaccountId: providerId, complianceId: providerId, reason }),
]);

export async function changeVoiceLines(admin: PlatformAdmin, body: unknown): Promise<{ changed: boolean }> {
  const input = parse(lineSchema, body), by = { adminEmail: admin.email, reason: input.reason };
  if (input.action === 'request')
    return { changed: await platformVoiceLineRequestSet({ requestId: input.requestId, status: input.status, reasonCode: input.reasonCode, ...by }) };
  // The database checks the exact form; this keeps out what it cannot even read.
  if ([input.subaccountId, input.complianceId].some((id) => id !== null && !/^[A-Za-z0-9-]+$/.test(id))) throw new AuthError('invalid_provider_id', 400, 'invalid_provider_id');
  return { changed: await platformVoiceProviderLink({ accountId: input.accountId, subaccountId: input.subaccountId, complianceId: input.complianceId, ...by }) };
}

/** POST /api/platform/voice/lines/declaration body. */
const declarationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('declare'), lineId: uuid, declaredOn: z.iso.date().refine((day) => day >= '2000-01-01'),
    reference: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]*$/), reason }),
  z.strictObject({ action: z.literal('withdraw'), lineId: uuid, reason }),
]);

export async function changeVoiceDeclaration(admin: PlatformAdmin, body: unknown): Promise<{ id: string }> {
  const input = parse(declarationSchema, body);
  return { id: await platformVoiceDeclarationSet({ lineId: input.lineId, declared: input.action === 'declare' ? { on: input.declaredOn, reference: input.reference } : null,
    adminEmail: admin.email, reason: input.reason, actorIsOwner: admin.owner }) };
}

/** walletOn: rent is charged once a price counts, so both switches are on. */
export async function loadVoiceNumberPrices(): Promise<PlatformVoicePrices> {
  return { walletOn: voiceLinesEnabled() && voiceWalletEnabled(), prices: await platformVoiceNumberPrices() };
}

export async function setVoiceNumberPrice(admin: PlatformAdmin, body: unknown): Promise<{ id: string }> {
  const input = parse(priceSchema, body);
  return { id: await platformVoiceNumberPriceSet({ paise: input.paise, validFrom: input.validFrom ? new Date(input.validFrom) : null, adminEmail: admin.email,
    reason: input.reason }) };
}
