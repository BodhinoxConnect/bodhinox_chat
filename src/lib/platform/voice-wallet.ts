// Platform console: the price of AI phone calls, their usage over all workspaces, and one workspace's calling balance (ca3-a).
// Server only. Money is whole paise, without GST. Every rule about money is in the crm_platform_voice_* functions, which also write both
// audit rows; here only the shape of a request is checked. The console's routes check the role ('billing') and the recent MFA first.

import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { checkTopupWithRazorpay, TOPUP_RUPEES, TopupError } from '@/lib/billing/voice-topups';
import { voiceWalletEnabled } from '@/lib/voice/flag';
import { queueRent } from '@/lib/voice/wallet/rent';
import type { PlatformAdmin, PlatformVoicePrices, PlatformVoiceUsageDay, PlatformVoiceWallet, VoiceTopupCheck, VoiceWalletChange } from '@/types/platform';
import { recordPlatformAudit } from './audit';
import { platformVoicePrices, platformVoicePriceSet, platformVoiceUsage, platformVoiceWallet, platformVoiceWalletEntry } from './db';

const DAY_MS = 86_400_000;
/** What crm_platform_voice_usage answers at most. */
const MAX_DAYS = 93;
/** One free credit adds at most as much as the largest top-up: a slip of the keyboard is refused in words. */
const CREDIT_MAX_PAISE = TOPUP_RUPEES.max * 100;

export const uuid = z.uuid().transform((id) => id.toLowerCase());
// PostgreSQL cannot store U+0000 in a text.
export const reason = z.string().trim().min(10).max(500).regex(/^[^\u0000]*$/);
const paise = z.number().int().positive().max(1_000_000_000_000);

/** Unknown keys are refused. Throws 400 reason_required when only the reason is wrong, else 400 invalid. */
export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const code = parsed.error.issues.every((issue) => issue.path[0] === 'reason') ? 'reason_required' : 'invalid';
  throw new AuthError(code, 400, code);
}

export async function loadVoicePrices(): Promise<PlatformVoicePrices> {
  return { walletOn: voiceWalletEnabled(), prices: await platformVoicePrices() };
}

/** POST /api/platform/voice/price body: validFrom null = from now on. */
export const priceSchema = z.strictObject({ paise, validFrom: z.iso.datetime({ offset: true }).nullable(), reason });

export async function setVoicePrice(admin: PlatformAdmin, body: unknown): Promise<{ id: string }> {
  const input = parse(priceSchema, body);
  return { id: await platformVoicePriceSet({ paise: input.paise, validFrom: input.validFrom ? new Date(input.validFrom) : null, adminEmail: admin.email,
    reason: input.reason }) };
}

/** Query from=YYYY-MM-DD, to=YYYY-MM-DD: days of India time, both included, at most 93. */
export async function loadVoiceUsage(params: URLSearchParams): Promise<{ days: PlatformVoiceUsageDay[] }> {
  const { from, to } = parse(z.object({ from: z.iso.date(), to: z.iso.date() }), { from: params.get('from'), to: params.get('to') });
  const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
  if (days < 1 || days > MAX_DAYS) throw new AuthError('invalid', 400, 'invalid');
  return { days: await platformVoiceUsage(from, to) };
}

export async function loadVoiceWallet(accountId: string): Promise<PlatformVoiceWallet> {
  const wallet = await platformVoiceWallet(accountId);
  if (!wallet) throw new AuthError('unknown_account', 404, 'unknown_account');
  return { walletOn: voiceWalletEnabled(), creditMaxPaise: CREDIT_MAX_PAISE, ...wallet };
}

/** POST /api/platform/tenants/:id/voice-wallet body. requestId: made once per form, so a repeat never books twice. */
const walletSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('credit'), paise, requestId: uuid, reason }),
  // No default: staff say each time whether free credit or paid money is taken, because only the second lowers what can be refunded.
  z.strictObject({ action: z.literal('correction'), fromCredit: z.boolean(), paise, requestId: uuid, reason }),
  z.strictObject({ action: z.literal('refund'), paise: paise.multipleOf(100), topupId: uuid, requestId: uuid, reason }),
  z.strictObject({ action: z.literal('check'), topupId: uuid, reason }),
]);

export async function changeVoiceWallet(admin: PlatformAdmin, accountId: string, body: unknown):
  Promise<VoiceWalletChange | VoiceTopupCheck> {
  const input = parse(walletSchema, body);
  if (input.action === 'credit' && input.paise > CREDIT_MAX_PAISE) throw new AuthError('credit_too_high', 400, 'credit_too_high');
  if (input.action !== 'check') {
    const change = await platformVoiceWalletEntry({ accountId, kind: input.action, paise: input.paise, topupId: input.action === 'refund' ? input.topupId : null,
      fromCredit: input.action === 'correction' && input.fromCredit, requestId: input.requestId, adminEmail: admin.email, reason: input.reason });
    // A line that waits for its rent comes back at once (ca3-b). The credit is booked: a failure here only leaves that to the next hourly turn.
    if (input.action === 'credit') try {
      await queueRent(accountId, `staff:${input.requestId}`);
    } catch (error) {
      console.error('[voice] rent not queued after a credit', error instanceof Error ? error.name : 'unknown');
    }
    return change;
  }
  // One row before Razorpay is asked, because money may be added and never without a trace of who asked; and one with the answer.
  const audit = (action: string, detail?: Record<string, unknown>) =>
    recordPlatformAudit({ adminEmail: admin.email, action, accountId, targetRef: input.topupId, reason: input.reason, detail });
  await audit('voice_topup.checked');
  let check: VoiceTopupCheck;
  try {
    check = await checkTopupWithRazorpay(accountId, input.topupId);
  } catch (error) {
    if (!(error instanceof TopupError)) throw error;
    await audit('voice_topup.check_result', { result: error.code });
    throw new AuthError(error.code, error.status, error.code);
  }
  await audit('voice_topup.check_result', { result: check.result, second_payments: check.secondPayments });
  return check;
}
