import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { generateSecret, generateURI, verify } from 'otplib';
import { getAuthPrisma } from '@/lib/db/prisma';
import { hashToken } from './csrf';
import { sendAuthEmail } from './email';
import { mfaCodeEmail } from './email-content';
import { AuthError } from './errors';
import {
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_GAP_MS,
  EMAIL_CODE_TTL_MS,
  emailCodesAvailable,
  mfaTeamEnforcementEnabled,
} from './mfa-config';
import { otpHourlyLimit, otpNewNumberHourlyLimit, whatsappCodesAvailable, whatsappCodesEnabled, whatsappSendConfigured } from './mfa-whatsapp-config';
import { mfaPolicyFor, verifiedMethod, type MfaMethod } from './mfa-policy';
import { smsCodesAvailable, smsCodesEnabled, smsOtpHourlyLimit, smsOtpNewNumberHourlyLimit, smsSendConfigured } from './mfa-sms-config';
import { enforceAuthRateLimit, takeAuthRateLimits, type AuthRateLimit, type AuthTransaction } from './service';
import type { AuthContext } from './session';
import { forgetCachedSessions } from './session-cache';
import { verifyPassword } from './password';
import { setAuditIp } from './request-ip';
import { contactIndianMobile } from '@/lib/sms/render';
import { userEmailLocale } from './user-email-locale';
import { sendWhatsAppCode } from './whatsapp-otp';

function key(): Buffer {
  const configured = process.env.AUTH_MFA_ENCRYPTION_KEY;
  if (!configured || !/^[a-f0-9]{64}$/i.test(configured))
    throw new Error('AUTH_MFA_ENCRYPTION_KEY must be a random 32-byte hex key');
  return Buffer.from(configured, 'hex');
}
export function encryptMfaSecret(secret: string): string {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([
    cipher.update(secret, 'utf8'),
    cipher.final(),
  ]);
  return [
    iv.toString('hex'),
    encrypted.toString('hex'),
    cipher.getAuthTag().toString('hex'),
  ].join(':');
}
export function decryptMfaSecret(value: string): string {
  const [iv, encrypted, tag] = value
    .split(':')
    .map((v) => Buffer.from(v, 'hex'));
  if (!iv || iv.length !== 12 || !tag || tag.length !== 16)
    throw new Error('Invalid encrypted MFA factor');
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    'utf8'
  );
}
type Factor = {
  id: string;
  user_id: string;
  secret_encrypted: string;
  verified_at: Date | null;
  last_used_step: bigint | null;
  recovery_hashes: string[];
  /** v1.4-q: an email factor has an empty secret; its codes are in auth_mfa_challenges. */
  kind: MfaMethod;
  pending_secret_encrypted: string | null;
  /** v1.4-r: the confirmed login phone of a WhatsApp or SMS factor; null once a workspace removed it. */
  whatsapp_phone: string | null;
  whatsapp_account_id: string | null;
};
/** The second step is missing. For a code that is sent (by email, on WhatsApp or by SMS), `sent` says whether one is on its way. */
export class MfaRequiredError extends AuthError {
  sent?: boolean;
  /** No code went out because a send limit is reached. */
  limited?: boolean;
  constructor(
    readonly userId: string,
    readonly method: MfaMethod
  ) {
    super('Enter your authenticator or recovery code', 401, 'mfa_required');
  }
}
/** Filled in by a send that was refused: why no code went out. */
export interface CodeSendNote { limited?: boolean }
const isLimit = (error: unknown) => error instanceof AuthError && error.code === 'rate_limited';
const invalidCode = () =>
  new AuthError(
    'Invalid or already used authentication code',
    401,
    'mfa_invalid'
  );
/** A wrong sent code whose try must be stored: mfaTransaction commits for this refusal only. */
class CountedTryError extends AuthError {
  constructor() {
    super('Invalid or already used authentication code', 401, 'mfa_invalid');
  }
}
declare const countsTries: unique symbol;
/** A transaction from mfaTransaction, the only kind a code may be checked in. */
export type MfaTransaction = AuthTransaction & { readonly [countsTries]: true };
/**
 * An identity transaction that may check a code. It rolls back on any error, except that a wrong sent code
 * commits, so the try stays counted. The count is made under the caller's row locks, on the same connection: tries
 * at once cannot pass five, and a sign-in never waits for a second connection. Only locks and writes that may
 * stand after a wrong code belong before checkMfa.
 */
export async function mfaTransaction<T>(work: (tx: MfaTransaction) => Promise<T>): Promise<T> {
  const result = await getAuthPrisma().$transaction(async (tx) => {
    try {
      return { value: await work(tx as unknown as MfaTransaction) };
    } catch (error) {
      if (error instanceof CountedTryError) return { error };
      throw error;
    }
  });
  if ('error' in result) throw result.error;
  return result.value;
}
/** The time step of a right code, null for a wrong or already used one. */
async function totpStep(
  encrypted: string,
  code: string,
  lastStep: bigint | null
): Promise<bigint | null> {
  const result = await verify({
    secret: decryptMfaSecret(encrypted),
    token: code,
    epochTolerance: [30, 0],
    ...(lastStep === null ? {} : { afterTimeStep: Number(lastStep) }),
  });
  return result.valid && 'timeStep' in result ? BigInt(result.timeStep!) : null;
}
async function consumeCode(
  tx: MfaTransaction,
  factor: Factor,
  code: string
): Promise<void> {
  if (/^\d{6}$/.test(code)) {
    if (factor.kind === 'email') return consumeSentCode(tx, factor.user_id, code, 'email');
    if (isPhoneChannel(factor.kind)) {
      if (!factor.whatsapp_phone) throw invalidCode();
      return consumeSentCode(tx, factor.user_id, code, factor.kind, phoneTargetHash(factor.whatsapp_phone));
    }
    const step = await totpStep(factor.secret_encrypted, code, factor.last_used_step);
    if (step !== null) {
      await tx.$executeRaw`UPDATE auth_mfa_factors SET last_used_step=${step} WHERE id=${factor.id}::uuid`;
      return;
    }
  } else if (
    code.length <= 100 &&
    factor.verified_at &&
    factor.recovery_hashes.includes(hashToken(code.trim().toUpperCase()))
  ) {
    await tx.$executeRaw`UPDATE auth_mfa_factors SET recovery_hashes=array_remove(recovery_hashes,${hashToken(code.trim().toUpperCase())}) WHERE id=${factor.id}::uuid`;
    return;
  }
  throw invalidCode();
}

// ---------------------------------------------------------------- codes by email (v1.4-q), on WhatsApp (v1.4-r) and by SMS (v2.3-c)
const sentCodeHash = (challengeId: string, code: string): Buffer =>
  createHmac('sha256', key()).update(`${challengeId}:${code}`).digest();
const phoneTargetHash = (phone: string): string => createHmac('sha256', key()).update(`phone:${phone}`).digest('hex');
/**
 * Counts the try and uses the code up with the caller's transaction. A wrong code commits (mfaTransaction), so the
 * try stands; a sign-in refused for another reason rolls back and does not cost the code. The caller holds the
 * factor row, so two requests cannot use one code. A code to a phone counts only for the number it was sent to.
 */
async function consumeSentCode(
  tx: MfaTransaction,
  userId: string,
  code: string,
  channel: 'email' | PhoneChannel,
  targetHash: string | null = null
): Promise<void> {
  const [challenge] = await tx.$queryRaw<
    { id: string; code_hash: string }[]
  >`UPDATE auth_mfa_challenges SET attempts=attempts+1 WHERE attempts<${EMAIL_CODE_MAX_ATTEMPTS} AND id=(
      SELECT id FROM auth_mfa_challenges WHERE user_id=${userId}::uuid AND channel=${channel} AND consumed_at IS NULL AND expires_at>NOW()
        AND target_hash IS NOT DISTINCT FROM ${targetHash}::text
      ORDER BY created_at DESC LIMIT 1)
    RETURNING id,code_hash`;
  if (!challenge) throw invalidCode();
  if (!timingSafeEqual(sentCodeHash(challenge.id, code), Buffer.from(challenge.code_hash, 'hex')))
    throw new CountedTryError();
  const used = await tx.$executeRaw`UPDATE auth_mfa_challenges SET consumed_at=NOW() WHERE id=${challenge.id}::uuid AND consumed_at IS NULL`;
  if (!used) throw invalidCode();
}
/** A code that still works and went out under a minute ago: no new email then. */
async function hasFreshCode(db: Pick<AuthTransaction, '$queryRaw'>, userId: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM auth_mfa_challenges WHERE user_id=${userId}::uuid AND channel='email' AND consumed_at IS NULL
      AND attempts<${EMAIL_CODE_MAX_ATTEMPTS} AND created_at>${new Date(Date.now() - EMAIL_CODE_RESEND_GAP_MS)}`;
  return !!rows[0];
}
/**
 * Emails a new code to someone whose second step is email, or who is setting that up. Call it outside any
 * transaction, and only after the first step was proven. True when a code went out, now or under a minute ago.
 * Nothing is sent again by itself: asking for another code is the person's own action.
 */
export async function startEmailChallenge(userId: string, accountId?: string, note: CodeSendNote = {}): Promise<boolean> {
  if (!emailCodesAvailable()) return false;
  const id = randomUUID(),
    code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  let created = false;
  try {
    if (await hasFreshCode(getAuthPrisma(), userId)) return true;
    await enforceAuthRateLimit('mfa-email-send', userId, 5, 900);
    const email = await getAuthPrisma().$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<{ email: string }[]>`
        SELECT u.email FROM auth_users u JOIN auth_mfa_factors f ON f.user_id=u.id AND f.kind='email'
        WHERE u.id=${userId}::uuid AND u.disabled_at IS NULL FOR UPDATE OF u`;
      if (!user) return null;
      // Another request was first: its code is the one that works.
      if (await hasFreshCode(tx, userId)) return undefined;
      await tx.$executeRaw`UPDATE auth_mfa_challenges SET consumed_at=NOW() WHERE user_id=${userId}::uuid AND channel='email' AND consumed_at IS NULL`;
      await tx.$executeRaw`INSERT INTO auth_mfa_challenges(id,user_id,channel,code_hash,expires_at)
        VALUES(${id}::uuid,${userId}::uuid,'email',${sentCodeHash(id, code).toString('hex')},${new Date(Date.now() + EMAIL_CODE_TTL_MS)})`;
      return user.email;
    });
    if (!email) return email === undefined;
    created = true;
    await sendAuthEmail({
      from: process.env.AUTH_EMAIL_FROM,
      to: email,
      ...mfaCodeEmail(code, await userEmailLocale(userId, accountId)),
    });
    return true;
  } catch (error) {
    // A limit or a failed send is expected here. Names only, never the code or the address.
    if (isLimit(error)) note.limited = true;
    console.error(
      '[auth] sign-in code not sent',
      error instanceof AuthError ? error.code : error instanceof Error ? error.name : 'unknown'
    );
    if (created)
      await getAuthPrisma()
        .$executeRaw`UPDATE auth_mfa_challenges SET consumed_at=NOW() WHERE id=${id}::uuid AND consumed_at IS NULL`.catch(() => undefined);
    return false;
  }
}
/** Loaded only when a code goes by SMS: sign-in is part of most of the app, and the SMS provider's code would come along. Not loaded: nothing was sent. */
const sendSmsCode = (phone: string, code: string) => import('./sms-otp').then((sms) => sms.sendSmsCode(phone, code), () => 'refused' as const);
const alertSmsCodeLimit = (maximum: number, newNumbers: boolean) => import('./sms-otp').then((sms) => sms.alertSmsCodeLimit(maximum, newNumbers), () => undefined);
/** The ways a code reaches the person's login phone: one challenge flow, each with its own sender and limits. */
type PhoneChannel = 'whatsapp' | 'sms';
const isPhoneChannel = (kind: MfaMethod | null | undefined): kind is PhoneChannel => kind === 'whatsapp' || kind === 'sms';
const PHONE_CHANNELS: Record<PhoneChannel, {
  configured: () => boolean;
  /** Whether codes can go to this number at all. */
  reaches: (phone: string) => boolean;
  send: (phone: string, code: string) => Promise<'sent' | 'refused' | 'unclear'>;
  hourlyLimit: () => number;
  newNumberHourlyLimit: () => number;
  /** Told each time an hourly limit over all workspaces refuses a code. Never throws. */
  onHourlyLimit?: (maximum: number, newNumbers: boolean) => Promise<void>;
}> = {
  whatsapp: { configured: whatsappSendConfigured, reaches: () => true, send: sendWhatsAppCode, hourlyLimit: otpHourlyLimit, newNumberHourlyLimit: otpNewNumberHourlyLimit },
  sms: { configured: smsSendConfigured, reaches: (phone) => !!contactIndianMobile(phone), send: sendSmsCode, hourlyLimit: smsOtpHourlyLimit,
    newNumberHourlyLimit: smsOtpNewNumberHourlyLimit, onHourlyLimit: alertSmsCodeLimit },
};
/**
 * A code to this number that still works and went out under a minute ago. unclear: null while it is being
 * sent (longer than a send can take means that request died), then whether the provider's answer was unclear.
 */
async function freshPhoneCode(db: Pick<AuthTransaction, '$queryRaw'>, channel: PhoneChannel, userId: string, targetHash: string) {
  const rows = await db.$queryRaw<{ unclear: boolean | null }[]>`
    SELECT COALESCE(delivery_unclear,CASE WHEN created_at<NOW()-INTERVAL '10 seconds' THEN true END) AS unclear FROM auth_mfa_challenges WHERE user_id=${userId}::uuid AND channel=${channel}
      AND target_hash=${targetHash} AND consumed_at IS NULL AND attempts<${EMAIL_CODE_MAX_ATTEMPTS}
      AND created_at>${new Date(Date.now() - EMAIL_CODE_RESEND_GAP_MS)} ORDER BY created_at DESC LIMIT 1`;
  return rows[0];
}
/** What became of the message another request is sending now. Waits without a lock or a transaction, at most ten seconds. */
async function deliveryOfFreshCode(channel: PhoneChannel, userId: string, targetHash: string): Promise<boolean> {
  for (;;) {
    const fresh = await freshPhoneCode(getAuthPrisma(), channel, userId, targetHash);
    // Gone: refused, or already used.
    if (!fresh) return false;
    if (fresh.unclear !== null) return !fresh.unclear;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
/** Codes a day to one confirmed number, over all the people who confirmed it: several may share a phone, but one phone never takes an hour's codes. */
const NUMBER_DAILY_LIMIT = 20;
/**
 * The send limits, all or none: a code that one of them refuses uses up nothing. A number nobody confirmed yet has its own, tighter ones (per
 * person, workspace, number and hour): anyone can list a stranger's number in their own workspace, and must not use up the limits that
 * sign-ins need. Once confirmed: per person, person and number, number, workspace (a quarter of the hour's codes) and hour over all workspaces.
 */
async function limitPhoneSend(channel: PhoneChannel, userId: string, phone: string, accountId: string | null | undefined): Promise<void> {
  const [own] = await getAuthPrisma().$queryRaw<{ id: string }[]>`SELECT id FROM auth_mfa_factors
    WHERE user_id=${userId}::uuid AND kind=${channel} AND verified_at IS NOT NULL AND whatsapp_phone=${phone}`;
  const { hourlyLimit, newNumberHourlyLimit, onHourlyLimit } = PHONE_CHANNELS[channel];
  const everyone: AuthRateLimit = own ? [`mfa-${channel}-global`, 'application', hourlyLimit(), 3600]
    : [`mfa-${channel}-new-global`, 'application', newNumberHourlyLimit(), 3600];
  const refused = await takeAuthRateLimits([[`mfa-${channel}-send`, userId, 5, 900], ...(own ? [
    [`mfa-${channel}-phone`, `${userId}:${phone}`, 10, 86_400],
    [`mfa-${channel}-number`, phone, NUMBER_DAILY_LIMIT, 86_400],
    [`mfa-${channel}-account`, accountId ?? userId, Math.ceil(hourlyLimit() / 4), 3600],
  ] : [
    [`mfa-${channel}-new-user`, userId, 5, 86_400],
    [`mfa-${channel}-new-account`, accountId ?? userId, 20, 86_400],
    [`mfa-${channel}-new-phone`, phone, 3, 86_400],
  ]) as AuthRateLimit[], everyone]);
  // Not awaited: the person who is signing in does not wait for the owner's email.
  if (refused === everyone) void onHourlyLimit?.(everyone[2], !own);
  if (refused) throw new AuthError('Too many attempts. Try again later.', 429, 'rate_limited');
}
/**
 * Sends a new code to the person's number, with the same rules as startEmailChallenge: outside any transaction, only
 * after the first step was proven. True when the provider accepted it, now or under a minute ago. One message for each
 * challenge, never repeated by the system: refused ends the challenge; unclear leaves it working, in case the message
 * arrived. Its outcome is stored only once it is known, so a crash in between is not shown as sent.
 * accountId: the workspace that lists the number.
 */
async function startPhoneChallenge(channel: PhoneChannel, userId: string, phone: string, accountId: string | null | undefined, note: CodeSendNote = {}): Promise<boolean> {
  if (!PHONE_CHANNELS[channel].configured() || !PHONE_CHANNELS[channel].reaches(phone)) return false;
  try {
    const db = getAuthPrisma(), id = randomUUID(), target = phoneTargetHash(phone);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const fresh = await freshPhoneCode(db, channel, userId, target);
    if (fresh) return await deliveryOfFreshCode(channel, userId, target);
    await limitPhoneSend(channel, userId, phone, accountId);
    const next = await db.$transaction(async (tx) => {
      // Still this person's number (it may have been removed meanwhile), under the lock that every change takes.
      const [user] = await tx.$queryRaw<{ id: string }[]>`
        SELECT u.id FROM auth_users u WHERE u.id=${userId}::uuid AND u.disabled_at IS NULL
          AND EXISTS(SELECT 1 FROM auth_mfa_factors f WHERE f.user_id=u.id AND f.kind=${channel}) FOR UPDATE`;
      if (!user) return 'stop';
      const [known] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT EXISTS(SELECT 1 FROM auth_mfa_factors WHERE user_id=${userId}::uuid AND kind=${channel} AND whatsapp_phone=${phone})
          OR EXISTS(SELECT 1 FROM auth_member_phones WHERE user_id=${userId}::uuid AND phone=${phone}) AS ok`;
      if (!known.ok) return 'stop';
      // Another request was first: its code is the one that works.
      if (await freshPhoneCode(tx, channel, userId, target)) return 'wait';
      await tx.$executeRaw`UPDATE auth_mfa_challenges SET consumed_at=NOW() WHERE user_id=${userId}::uuid AND consumed_at IS NULL`;
      await tx.$executeRaw`INSERT INTO auth_mfa_challenges(id,user_id,channel,code_hash,target_hash,delivery_unclear,expires_at)
        VALUES(${id}::uuid,${userId}::uuid,${channel},${sentCodeHash(id, code).toString('hex')},${target},NULL,${new Date(Date.now() + EMAIL_CODE_TTL_MS)})`;
      return 'send';
    });
    if (next === 'stop') return false;
    if (next === 'wait') return await deliveryOfFreshCode(channel, userId, target);
    const outcome = await PHONE_CHANNELS[channel].send(phone, code);
    if (outcome !== 'refused') await db.$executeRaw`UPDATE auth_mfa_challenges SET delivery_unclear=${outcome === 'unclear'} WHERE id=${id}::uuid`;
    else await db.$executeRaw`UPDATE auth_mfa_challenges SET consumed_at=NOW() WHERE id=${id}::uuid AND consumed_at IS NULL`;
    return outcome === 'sent';
  } catch (error) {
    // A limit is expected here. Names only, never the code or the number.
    if (isLimit(error)) note.limited = true;
    console.error(`[auth] ${channel} code not sent`, error instanceof AuthError ? error.code : error instanceof Error ? error.name : 'unknown');
    return false;
  }
}
/** Sends the code the person's second step needs, also while they set it up. False for an authenticator. */
export async function startCodeChallenge(userId: string, accountId?: string, note?: CodeSendNote): Promise<boolean> {
  const [factor] = await getAuthPrisma().$queryRaw<Pick<Factor, 'kind' | 'whatsapp_phone' | 'whatsapp_account_id'>[]>`
    SELECT kind,whatsapp_phone,whatsapp_account_id FROM auth_mfa_factors WHERE user_id=${userId}::uuid
      AND (verified_at IS NOT NULL OR created_at>NOW()-INTERVAL '10 minutes')`;
  if (factor?.kind === 'email') return startEmailChallenge(userId, accountId, note);
  if (isPhoneChannel(factor?.kind) && factor.whatsapp_phone) return startPhoneChallenge(factor.kind, userId, factor.whatsapp_phone, factor.whatsapp_account_id, note);
  return false;
}
/** Sends the code a refused step is waiting for, and says so on the error. */
export async function sendCodeForError(error: unknown, accountId?: string): Promise<void> {
  if (error instanceof MfaRequiredError && error.method === 'email')
    error.sent = await startEmailChallenge(error.userId, accountId, error);
  if (error instanceof MfaRequiredError && isPhoneChannel(error.method))
    error.sent = await startCodeChallenge(error.userId, accountId, error);
}
/**
 * "Send me a code" for a signed-in person, also while they set sent codes up. 'new-number': to the number on this
 * workspace's list, only in the ten minutes after enrollWhatsAppMfa confirmed who they are.
 */
export async function sendEmailCodeForSession(context: AuthContext, target?: 'new-number', note?: CodeSendNote): Promise<boolean> {
  const [factor] = await getAuthPrisma().$queryRaw<{ kind: MfaMethod; list_phone: string | null }[]>`
    SELECT f.kind,p.phone AS list_phone FROM auth_mfa_factors f
      LEFT JOIN auth_member_phones p ON p.user_id=f.user_id AND p.account_id=${context.accountId}::uuid
    WHERE f.user_id=${context.userId}::uuid AND CASE WHEN ${target === 'new-number'}::boolean
      THEN f.kind IN ('whatsapp','sms') AND f.verified_at IS NOT NULL AND f.pending_secret_encrypted IS NULL AND f.pending_created_at>NOW()-INTERVAL '10 minutes'
      ELSE f.kind IN ('email','whatsapp','sms') AND (f.verified_at IS NOT NULL OR f.created_at>NOW()-INTERVAL '10 minutes') END`;
  if (!factor)
    throw mfaTeamEnforcementEnabled() || whatsappCodesEnabled() || smsCodesEnabled()
      ? new AuthError('Codes by email are not set up', 400, 'mfa_email_not_enabled')
      : new AuthError('Not found', 404, 'not_found');
  if (target !== 'new-number' || !isPhoneChannel(factor.kind)) return startCodeChallenge(context.userId, context.accountId, note);
  if (!factor.list_phone) throw phoneMissing();
  if (!PHONE_CHANNELS[factor.kind].reaches(factor.list_phone)) throw phoneNotReached();
  return startPhoneChallenge(factor.kind, context.userId, factor.list_phone, context.accountId, note);
}
const phoneMissing = () =>
  new AuthError('Ask your workspace owner to add your phone number first', 409, 'login_phone_missing');
const phoneNotReached = () =>
  new AuthError('Codes by SMS go to Indian mobile numbers only. Use an authenticator app or another kind of code.', 409, 'login_phone_not_indian');
/** The number this workspace allows for the person, read under the caller's lock on their user row. */
async function listedPhone(tx: AuthTransaction, context: AuthContext): Promise<{ phone: string; verified_at: Date | null } | undefined> {
  const rows = await tx.$queryRaw<{ phone: string; verified_at: Date | null }[]>`
    SELECT phone,verified_at FROM auth_member_phones WHERE account_id=${context.accountId}::uuid AND user_id=${context.userId}::uuid`;
  return rows[0];
}

export async function checkMfa(
  tx: MfaTransaction,
  userId: string,
  code?: string,
  /** emailProven: the caller just proved the mailbox (a reset link), which is all an emailed code would prove. */
  options: { emailProven?: boolean } = {}
): Promise<boolean> {
  const factors = await tx.$queryRaw<
    Factor[]
  >`SELECT * FROM auth_mfa_factors WHERE user_id=${userId}::uuid AND verified_at IS NOT NULL FOR UPDATE`;
  if (!factors[0]) return false;
  if (!code && options.emailProven && factors[0].kind === 'email') return true;
  if (!code) throw new MfaRequiredError(userId, factors[0].kind);
  await consumeCode(tx, factors[0], code);
  return true;
}
async function confirmPassword(
  tx: AuthTransaction,
  context: AuthContext,
  password: string
): Promise<void> {
  const rows = await tx.$queryRaw<
    { password_hash: string }[]
  >`SELECT password_hash FROM auth_users WHERE id=${context.userId}::uuid FOR UPDATE`;
  if (!rows[0] || !(await verifyPassword(rows[0].password_hash, password)))
    throw new AuthError(
      'Current password is incorrect',
      401,
      'current_password_invalid'
    );
}
/** A Google sign-in this recent, on the same session, confirms enrolment for an account without a password. */
export const GOOGLE_REAUTH_MINUTES = 10;
/**
 * Re-authentication for sensitive actions (MFA enrolment, account deletion). Needs the current password. An account created through Google that never set a
 * password cannot give one, so for it (and only it) the current session must come from a Google
 * sign-in in the last GOOGLE_REAUTH_MINUTES minutes instead.
 */
export async function confirmIdentity(
  tx: AuthTransaction,
  context: AuthContext,
  password: string | undefined
): Promise<void> {
  const rows = await tx.$queryRaw<
    { password_set: boolean }[]
  >`SELECT password_set FROM auth_users WHERE id=${context.userId}::uuid FOR UPDATE`;
  if (!rows[0] || rows[0].password_set)
    return confirmPassword(tx, context, password ?? '');
  const fresh = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM auth_sessions WHERE id=${context.sessionId}::uuid AND user_id=${context.userId}::uuid
      AND sign_in_method='google' AND revoked_at IS NULL AND expires_at>NOW()
      AND created_at>NOW()-${GOOGLE_REAUTH_MINUTES}*INTERVAL '1 minute'`;
  if (!fresh[0])
    throw new AuthError(
      'Sign in with Google again to confirm it is you, then set up two-step verification',
      401,
      'google_reauth_required'
    );
}
/** Whether the user has a password of their own (false for an account created through Google). */
export async function hasOwnPassword(context: AuthContext): Promise<boolean> {
  const rows = await getAuthPrisma().$queryRaw<
    { password_set: boolean }[]
  >`SELECT password_set FROM auth_users WHERE id=${context.userId}::uuid`;
  return rows[0]?.password_set ?? true;
}
export async function enrollMfa(
  context: AuthContext,
  password: string | undefined
): Promise<{ secret: string; uri: string }> {
  const secret = generateSecret(),
    encrypted = encryptMfaSecret(secret);
  await getAuthPrisma().$transaction(async (tx) => {
    await confirmIdentity(tx, context, password);
    const factors = await tx.$queryRaw<
      Factor[]
    >`SELECT * FROM auth_mfa_factors WHERE user_id=${context.userId}::uuid FOR UPDATE`;
    if (factors[0]?.verified_at && factors[0].kind !== 'totp') {
      // Sent codes keep working until the authenticator is confirmed.
      await tx.$executeRaw`UPDATE auth_mfa_factors SET pending_secret_encrypted=${encrypted},pending_created_at=NOW() WHERE id=${factors[0].id}::uuid`;
      return;
    }
    if (factors[0]?.verified_at)
      throw new AuthError('MFA is already enabled', 409);
    await tx.$executeRaw`INSERT INTO auth_mfa_factors(id,user_id,secret_encrypted,recovery_hashes)
      VALUES(${randomUUID()}::uuid,${context.userId}::uuid,${encrypted},ARRAY[]::text[])
      ON CONFLICT(user_id) DO UPDATE SET kind='totp',secret_encrypted=EXCLUDED.secret_encrypted,last_used_step=NULL,created_at=NOW(),
        whatsapp_phone=NULL,whatsapp_account_id=NULL`;
  });
  return {
    secret,
    uri: generateURI({ issuer: 'Bodhinox', label: context.user.email, secret }),
  };
}
/** v1.4-q: codes by email instead of an authenticator. Sends the first code, which verifyMfaEnrollment confirms. */
export async function enrollEmailMfa(
  context: AuthContext,
  password: string | undefined
): Promise<{ method: 'email'; sent: boolean }> {
  if (!mfaTeamEnforcementEnabled())
    throw new AuthError('Not found', 404, 'not_found');
  if (!emailCodesAvailable())
    throw new AuthError('Outgoing email is not set up', 503, 'email_unavailable');
  await getAuthPrisma().$transaction(async (tx) => {
    await confirmIdentity(tx, context, password);
    if (!(await mfaPolicyFor(tx, context.userId, context.accountId)).allowEmail)
      throw new AuthError('This workspace accepts an authenticator app only', 403, 'mfa_email_not_allowed');
    const factors = await tx.$queryRaw<
      Factor[]
    >`SELECT * FROM auth_mfa_factors WHERE user_id=${context.userId}::uuid FOR UPDATE`;
    if (factors[0]?.verified_at)
      throw new AuthError('MFA is already enabled', 409);
    await tx.$executeRaw`INSERT INTO auth_mfa_factors(id,user_id,kind,secret_encrypted,recovery_hashes)
      VALUES(${randomUUID()}::uuid,${context.userId}::uuid,'email','',ARRAY[]::text[])
      ON CONFLICT(user_id) DO UPDATE SET kind='email',secret_encrypted='',last_used_step=NULL,created_at=NOW(),
        whatsapp_phone=NULL,whatsapp_account_id=NULL`;
  });
  return {
    method: 'email',
    sent: await startEmailChallenge(context.userId, context.accountId),
  };
}
/** v1.4-r: codes on WhatsApp. */
export async function enrollWhatsAppMfa(context: AuthContext, password: string | undefined): Promise<{ method: 'whatsapp'; sent: boolean }> {
  if (!whatsappCodesEnabled())
    throw new AuthError('Not found', 404, 'not_found');
  if (!whatsappCodesAvailable())
    throw new AuthError('Codes on WhatsApp are not available right now', 503, 'whatsapp_unavailable');
  return enrollPhoneMfa('whatsapp', context, password);
}
/** v2.3-c: codes by SMS, to the same login phone. */
export async function enrollSmsMfa(context: AuthContext, password: string | undefined): Promise<{ method: 'sms'; sent: boolean }> {
  if (!smsCodesEnabled())
    throw new AuthError('Not found', 404, 'not_found');
  if (!smsCodesAvailable())
    throw new AuthError('Codes by SMS are not available right now', 503, 'sms_unavailable');
  return enrollPhoneMfa('sms', context, password);
}
/**
 * Codes to the number this workspace's owner or admin listed for the person, who confirms it with
 * the code (verifyMfaEnrollment). For someone who uses this kind of code already: their list number changed, and the old
 * one keeps working until then. pending_created_at without a secret marks that step, so only a session that just
 * confirmed who it is can move the second step to another phone.
 */
async function enrollPhoneMfa<C extends PhoneChannel>(
  channel: C,
  context: AuthContext,
  password: string | undefined
): Promise<{ method: C; sent: boolean }> {
  const phone = await getAuthPrisma().$transaction(async (tx) => {
    await confirmIdentity(tx, context, password);
    const policy = await mfaPolicyFor(tx, context.userId, context.accountId);
    if (!policy.allowEmail)
      throw new AuthError('This workspace accepts an authenticator app only', 403, 'mfa_email_not_allowed');
    if (channel === 'sms' && !policy.allowSms)
      throw new AuthError('This workspace does not accept codes by SMS', 403, 'mfa_sms_not_allowed');
    const listed = await listedPhone(tx, context);
    if (!listed) throw phoneMissing();
    if (!PHONE_CHANNELS[channel].reaches(listed.phone)) throw phoneNotReached();
    const [factor] = await tx.$queryRaw<
      Factor[]
    >`SELECT * FROM auth_mfa_factors WHERE user_id=${context.userId}::uuid FOR UPDATE`;
    if (factor?.verified_at) {
      if (factor.kind !== channel || (factor.whatsapp_phone === listed.phone && listed.verified_at))
        throw new AuthError('MFA is already enabled', 409);
      await tx.$executeRaw`UPDATE auth_mfa_factors SET pending_secret_encrypted=NULL,pending_created_at=NOW() WHERE id=${factor.id}::uuid`;
      return listed.phone;
    }
    await tx.$executeRaw`INSERT INTO auth_mfa_factors(id,user_id,kind,secret_encrypted,recovery_hashes,whatsapp_phone,whatsapp_account_id)
      VALUES(${randomUUID()}::uuid,${context.userId}::uuid,${channel},'',ARRAY[]::text[],${listed.phone},${context.accountId}::uuid)
      ON CONFLICT(user_id) DO UPDATE SET kind=EXCLUDED.kind,secret_encrypted='',last_used_step=NULL,created_at=NOW(),pending_secret_encrypted=NULL,
        pending_created_at=NULL,whatsapp_phone=EXCLUDED.whatsapp_phone,whatsapp_account_id=EXCLUDED.whatsapp_account_id`;
    return listed.phone;
  });
  return { method: channel, sent: await startPhoneChallenge(channel, context.userId, phone, context.accountId) };
}
/** The code was right: the workspace's list must still name this number, which is now confirmed. */
async function confirmListedPhone(tx: AuthTransaction, userId: string, accountId: string | null, phone: string, ip?: string | null): Promise<void> {
  const confirmed = await tx.$executeRaw`UPDATE auth_member_phones SET verified_at=NOW(),updated_at=NOW()
    WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid AND phone=${phone}`;
  if (!confirmed) throw phoneChanged();
  await setAuditIp(tx, ip);
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${accountId}::uuid,${userId}::uuid,'member.login_phone_confirmed',${userId},'{}'::jsonb)`;
}
const phoneChanged = () =>
  new AuthError('Your phone number was changed meanwhile. Start again.', 409, 'login_phone_changed');
function recoveryCodes(): string[] {
  return Array.from({ length: 10 }, () =>
    randomBytes(10).toString('hex').toUpperCase()
  );
}
export async function verifyMfaEnrollment(
  context: AuthContext,
  code: string,
  ip?: string | null
): Promise<string[]> {
  const codes = recoveryCodes();
  await mfaTransaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM auth_users WHERE id=${context.userId}::uuid FOR UPDATE`;
    const rows = await tx.$queryRaw<
      Factor[]
    >`SELECT * FROM auth_mfa_factors WHERE user_id=${context.userId}::uuid
      AND CASE WHEN verified_at IS NULL THEN created_at ELSE pending_created_at END>NOW()-INTERVAL '10 minutes' FOR UPDATE`;
    const factor = rows[0];
    const pending = factor?.verified_at ? factor.pending_secret_encrypted : null;
    const newNumber = factor?.verified_at && !pending && isPhoneChannel(factor.kind) ? factor.kind : null;
    if (!factor || (factor.verified_at && !pending && !newNumber))
      throw new AuthError('Start MFA enrollment first', 400);
    if (pending) {
      // From sent codes to an authenticator in place: there is no moment without a second step.
      const step = await totpStep(pending, code, null);
      if (step === null) throw invalidCode();
      await tx.$executeRaw`UPDATE auth_mfa_factors SET kind='totp',secret_encrypted=pending_secret_encrypted,last_used_step=${step},
        pending_secret_encrypted=NULL,pending_created_at=NULL,whatsapp_phone=NULL,whatsapp_account_id=NULL WHERE id=${factor.id}::uuid`;
    } else if (newNumber) {
      const listed = await listedPhone(tx, context);
      if (!listed) throw phoneMissing();
      const target = phoneTargetHash(listed.phone);
      const [last] = await tx.$queryRaw<{ target_hash: string }[]>`SELECT target_hash FROM auth_mfa_challenges
        WHERE user_id=${context.userId}::uuid AND channel=${newNumber} AND consumed_at IS NULL AND expires_at>NOW() ORDER BY created_at DESC LIMIT 1`;
      // The list changed after the code went out: that code is for another number. A code to the old confirmed number is
      // only a sign-in that came in between: the answer is then a wrong code, and a new one can be sent.
      const signInTarget = factor.whatsapp_phone && phoneTargetHash(factor.whatsapp_phone);
      if (last && last.target_hash !== target && last.target_hash !== signInTarget) throw phoneChanged();
      await consumeSentCode(tx, context.userId, code, newNumber, target);
      await confirmListedPhone(tx, context.userId, context.accountId, listed.phone, ip);
      await tx.$executeRaw`UPDATE auth_mfa_factors SET whatsapp_phone=${listed.phone},whatsapp_account_id=${context.accountId}::uuid,
        pending_created_at=NULL WHERE id=${factor.id}::uuid`;
    } else {
      if (isPhoneChannel(factor.kind) && !factor.whatsapp_phone) throw phoneChanged();
      await consumeCode(tx, factor, code);
      if (isPhoneChannel(factor.kind)) await confirmListedPhone(tx, context.userId, factor.whatsapp_account_id, factor.whatsapp_phone!, ip);
    }
    await tx.$executeRaw`UPDATE auth_mfa_factors SET verified_at=NOW(),recovery_hashes=${codes.map(hashToken)}::text[] WHERE id=${factor.id}::uuid`;
    await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()) WHERE user_id=${context.userId}::uuid AND id<>${context.sessionId}::uuid`;
    forgetCachedSessions({ userId: context.userId });
    const { enrollmentOnly } = await mfaPolicyFor(tx, context.userId, context.accountId);
    await tx.$executeRaw`UPDATE auth_sessions SET mfa_verified_at=NOW(),enrollment_only=${enrollmentOnly} WHERE id=${context.sessionId}::uuid AND revoked_at IS NULL`;
  });
  return codes;
}
export async function disableMfa(
  context: AuthContext,
  password: string,
  code: string
): Promise<void> {
  await mfaTransaction(async (tx) => {
    await confirmPassword(tx, context, password);
    if (!(await checkMfa(tx, context.userId, code)))
      throw new AuthError('MFA is not enabled', 400);
    await tx.$executeRaw`DELETE FROM auth_mfa_factors WHERE user_id=${context.userId}::uuid`;
    await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()) WHERE user_id=${context.userId}::uuid`;
    forgetCachedSessions({ userId: context.userId });
  });
}
export interface MfaInfo {
  enabled: boolean;
  /** Both left out while MFA_TEAM_ENFORCEMENT_ENABLED is off, except `method` for someone who already uses sent codes. */
  method?: MfaMethod | null;
  policy?: {
    required: boolean;
    /** This session may only set up two-step login. */
    enforced: boolean;
    satisfied: boolean;
    dueAt: string | null;
    allowEmail: boolean;
    emailAvailable: boolean;
    /** v2.3-c: left out while MFA_SMS_CODE_ENABLED is off. Codes by SMS need allowEmail too. */
    allowSms?: boolean;
  };
  /** v1.4-r: left out while MFA_WHATSAPP_CODE_ENABLED is off. */
  whatsapp?: PhoneCodeInfo;
  /** v2.3-c: left out while MFA_SMS_CODE_ENABLED is off. phoneSupported: false when that number is not an Indian mobile number. */
  sms?: PhoneCodeInfo & { phoneSupported: boolean };
}
interface PhoneCodeInfo {
  available: boolean;
  /** The last two digits of the number this workspace lists for the person; null: none yet. */
  phoneEnding: string | null;
  /** They use this kind of code, and that number is not confirmed yet. */
  needsConfirmation: boolean;
}
async function phoneCodeInfo(context: AuthContext, method: MfaMethod | null): Promise<Pick<MfaInfo, 'whatsapp' | 'sms'>> {
  if (!whatsappCodesEnabled() && !smsCodesEnabled()) return {};
  const [listed] = await getAuthPrisma().$queryRaw<{ phone: string; open: boolean }[]>`
    SELECT p.phone,p.verified_at IS NULL OR f.whatsapp_phone IS DISTINCT FROM p.phone AS open FROM auth_member_phones p
      LEFT JOIN auth_mfa_factors f ON f.user_id=p.user_id
    WHERE p.account_id=${context.accountId}::uuid AND p.user_id=${context.userId}::uuid`;
  const phoneEnding = listed?.phone.slice(-2) ?? null;
  const needsConfirmation = (channel: PhoneChannel) => method === channel && listed?.open === true;
  return {
    ...(whatsappCodesEnabled() ? { whatsapp: { available: whatsappCodesAvailable(), phoneEnding, needsConfirmation: needsConfirmation('whatsapp') } } : {}),
    ...(smsCodesEnabled() ? { sms: { available: smsCodesAvailable(), phoneEnding, needsConfirmation: needsConfirmation('sms'),
      phoneSupported: !listed || PHONE_CHANNELS.sms.reaches(listed.phone) } } : {}),
  };
}
export async function getMfaInfo(context: AuthContext): Promise<MfaInfo> {
  const method = await verifiedMethod(context.userId);
  const enabled = method !== null;
  const phoneCodes = await phoneCodeInfo(context, method);
  if (!mfaTeamEnforcementEnabled())
    return { enabled, ...(method && method !== 'totp' ? { method } : {}), ...phoneCodes };
  const policy = await mfaPolicyFor(getAuthPrisma(), context.userId, context.accountId);
  return {
    enabled,
    method,
    policy: {
      required: policy.required,
      enforced: context.enrollmentOnly === true,
      satisfied: policy.satisfied,
      dueAt: policy.dueAt?.toISOString() ?? null,
      allowEmail: policy.allowEmail,
      emailAvailable: emailCodesAvailable(),
      ...(smsCodesEnabled() ? { allowSms: policy.allowSms } : {}),
    },
    ...phoneCodes,
  };
}
/**
 * MFA step-up (Phase 14): proves the authenticator (TOTP, replay-protected through last_used_step)
 * or spends a recovery code, then marks the CURRENT session as freshly MFA-verified. Other sessions
 * are untouched. Platform administration requires this within PLATFORM_ADMIN_MFA_MAX_AGE.
 */
export async function stepUpMfa(context: AuthContext, code: string): Promise<Date> {
  return mfaTransaction(async (tx) => {
    if (!(await checkMfa(tx, context.userId, code)))
      throw new AuthError('Two-step verification is not enabled', 400, 'mfa_not_enabled');
    const rows = await tx.$queryRaw<{ mfa_verified_at: Date }[]>`
      UPDATE auth_sessions SET mfa_verified_at=NOW()
      WHERE id=${context.sessionId}::uuid AND user_id=${context.userId}::uuid AND revoked_at IS NULL AND expires_at>NOW()
      RETURNING mfa_verified_at`;
    if (!rows[0]) throw new AuthError('Session expired. Sign in again.', 401, 'unauthorized');
    return rows[0].mfa_verified_at;
  });
}
