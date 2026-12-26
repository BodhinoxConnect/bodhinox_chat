/**
 * What a caller gets when no AI agent can answer (ca3-b): a spoken message, a try to connect a tested staff phone, or nothing. Server only.
 *
 * inbound.ts asks here after the refusal is stored and in the same transaction, only while VOICE_LINES_ENABLED is on. The choice is kept in
 * voice_calls.fallback, so a request that is repeated because the reply was lost gets the same answer. A fault here leaves the refusal as it is.
 *
 * LOCKS: one advisory lock per line, after the call row and the calling balance; nothing that another call may hold is locked after it. Never
 * take it while the platform-wide live-call lock is held (inbound.ts gives that one back first).
 * Numbers are never logged. No text speaks of money, or holds the caller's name or number.
 */
import { Prisma } from '@prisma/client';
import { errorName } from '@/lib/ai/log';
import { getEntitlements } from '@/lib/billing/entitlements';
import { suspensionReason } from '@/lib/billing/suspension';
import type { TenantTransaction } from '@/lib/db/tenant';
import { checkRateLimit, type RateLimitOptions } from '@/lib/rate-limit';
import { createTask } from '@/lib/tasks/core';
import { callerSpellings } from './caller-number';
import { spokenName } from './capture-fields';
import { DEFAULT_VOICE_LANGUAGE, isVoiceLanguage, type VoiceLanguage } from './config';
import type { VoiceErrorCode } from './internal-http';
import { MIN_SHORT_CALL_SECONDS, walletMoney } from './wallet/hold';
import { affordableSeconds, walletMinutePrice } from './wallet/price';
import { rentRefusal } from './wallet/rent';

/**
 * The strongest thing a refusal allows. A code that is not listed gives the caller nothing. Money, plan and suspension never forward: a
 * forwarded call is a second paid call on our bill.
 */
export const FALLBACK_RULES = {
  line_off: 'forward', no_agent: 'forward', line_paused: 'forward', voice_off: 'forward', workspace_busy: 'forward', platform_busy: 'forward',
  no_balance: 'message', spend_cap: 'message', rent_due: 'message', plan_off: 'message', workspace_suspended: 'message',
} as const satisfies Partial<Record<VoiceErrorCode, 'forward' | 'message'>>;
export type FallbackCode = keyof typeof FALLBACK_RULES;

/** Spoken messages of the whole platform. Starting values, owner to confirm. */
export const FALLBACK_MESSAGE_RATE: RateLimitOptions = { limit: 30, windowMs: 60_000 };
/** Per line, asked first: one flooded line must not use up the messages of every workspace. */
export const FALLBACK_LINE_MESSAGE_RATE: RateLimitOptions = { limit: 10, windowMs: 60_000 };
/** Per line and day (India). Above it callers hear the message. Counted apart from the calls, which an admin can delete. */
export const FORWARD_RATE: RateLimitOptions = { limit: 30, windowMs: 86_400_000 };
/** A staff phone that diverts back to our line would ring in a circle: no second try for the same caller and line within this time. */
export const FORWARD_AGAIN_SECONDS = 60;
/** A repeated request gets the first answer again for this long; after that the call is closed. */
export const REPEAT_SECONDS = 30;
/** The longest wait for the line's lock: the refusal must not be lost over it. */
export const FALLBACK_LOCK_MS = 1_000;
/** The voice service refuses a longer text. */
export const FALLBACK_TEXT_MAX = 400;

const TASK_TITLE = 'Missed call: the AI phone agent could not answer';

/** The field `fallback` of a refused `inbound` (docs/voice-internal/voice-internal-v1.md). */
export interface VoiceFallback {
  mode: 'message' | 'forward';
  language: VoiceLanguage;
  voice: string | null;
  /** Spoken first, word for word. */
  text: string;
  /** Digits with the country code, only with 'forward'. */
  transfer_to: string | null;
  /** Spoken when the transfer fails, only with 'forward'. */
  failed_text: string | null;
}

/** Assumed wording, owner to confirm. NOT CHECKED YET: a native speaker must read the Hindi and Telugu before an outside caller hears them. */
const TEXTS: Record<VoiceLanguage, { hello: (name: string | null) => string; nobody: string; noted: string; later: string; emergency: string; connecting: string }> = {
  'en-IN': {
    hello: (name) => `Hello, this is an automated message${name ? ` from ${name}` : ''}.`,
    nobody: 'Nobody can take your call right now.', noted: 'We have noted your call and the team will contact you.', later: 'Please call again later.',
    emergency: 'In an emergency, please hang up and call 112.', connecting: 'Please wait, I am connecting you.',
  },
  'hi-IN': {
    hello: (name) => `नमस्ते, यह ${name ? `${name} की ओर से ` : ''}एक स्वचालित संदेश है।`,
    nobody: 'अभी कोई आपकी कॉल नहीं ले सकता।', noted: 'हमने आपकी कॉल दर्ज कर ली है और हमारी टीम आपसे संपर्क करेगी।', later: 'कृपया बाद में फिर से कॉल कीजिए।',
    emergency: 'आपात स्थिति में कृपया यह कॉल काटकर 112 पर कॉल कीजिए।', connecting: 'कृपया प्रतीक्षा कीजिए, आपकी कॉल जोड़ी जा रही है।',
  },
  'te-IN': {
    hello: (name) => `నమస్కారం, ఇది ${name ? `${name} నుండి ` : ''}ఆటోమేటిక్ సందేశం.`,
    nobody: 'ప్రస్తుతం మీ కాల్‌కు ఎవరూ సమాధానం ఇవ్వలేరు.', noted: 'మీ కాల్‌ను నమోదు చేసుకున్నాము, మా బృందం మిమ్మల్ని సంప్రదిస్తుంది.', later: 'దయచేసి తర్వాత మళ్లీ కాల్ చేయండి.',
    emergency: 'అత్యవసర పరిస్థితిలో దయచేసి ఈ కాల్ పెట్టేసి 112 కి కాల్ చేయండి.', connecting: 'దయచేసి వేచి ఉండండి, మీ కాల్‌ను కలుపుతున్నాము.',
  },
};

export interface FallbackFacts { workspace: string | null; language: string | null; voice_name: string | null; forward_to: string | null }

/** `callBack`: staff have the caller's number. Without a number to forward to, a 'forward' becomes the message. */
export function fallbackReply(mode: 'message' | 'forward', facts: FallbackFacts, callBack: boolean): VoiceFallback {
  const language = isVoiceLanguage(facts.language) ? facts.language : DEFAULT_VOICE_LANGUAGE;
  const words = TEXTS[language], transferTo = mode === 'forward' ? facts.forward_to : null;
  const message = (promise: boolean) =>
    [words.hello(spokenName(facts.workspace)), words.nobody, promise ? words.noted : words.later, words.emergency].join(' ');
  // A forwarded call opens no task, so nobody promises a call back when the forward fails.
  return {
    mode: transferTo ? 'forward' : 'message', language, voice: facts.voice_name,
    text: transferTo ? words.connecting : message(callBack && mode === 'message'),
    transfer_to: transferTo, failed_text: transferTo ? message(false) : null,
  };
}

export interface FallbackCall {
  accountId: string;
  lineId: string;
  callId: string;
  /** The caller's digits; null when the number is hidden. */
  caller: string | null;
}

interface LineFacts extends FallbackFacts {
  /** False for a line that was never activated: the operator tests its forward before the customer has paid. */
  paying: boolean;
  /** The caller is the staff phone itself or a line of ours: a forward would ring in a circle. */
  own_caller: boolean;
  /** India's date. */
  today: string;
}

/** forward_to: only while the line forwards, to the very number staff have tested, and never to a line of ours. */
async function fallbackFacts(tx: TenantTransaction, { accountId, lineId, caller }: FallbackCall): Promise<LineFacts> {
  const number = caller === null ? null : callerSpellings(caller)[0];
  const [facts] = await tx.$queryRaw<LineFacts[]>`SELECT a.name AS workspace, p.language, p.voice_name,
      CASE WHEN l.fallback = 'forward' AND l.forward_number = l.forward_allowed_number AND NOT crm_voice_number_is_line(l.forward_number)
        THEN l.forward_number END AS forward_to,
      (l.status = 'active' OR l.rent_paid_to IS NOT NULL) AS paying, to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS today,
      COALESCE(l.forward_number = ${number}::text OR crm_voice_number_is_line(${number}::text), false) AS own_caller
    FROM voice_lines l JOIN accounts a ON a.id = l.account_id
      LEFT JOIN voice_agent_profiles p ON p.account_id = l.account_id AND p.agent_id = l.agent_id
    WHERE l.account_id = ${accountId}::uuid AND l.id = ${lineId}::uuid`;
  if (!facts) throw new Error('voice line lost its row');
  return facts;
}

/** SQL condition: call `c` came from the same caller. A caller who has become a contact since is found by the number too. All hidden numbers count as one. */
const sameCaller = ({ callId, caller }: FallbackCall): Prisma.Sql => (caller === null
  ? Prisma.sql`(c.contact_id IS NULL AND c.remote_phone IS NULL)`
  : Prisma.sql`(c.remote_phone = ANY(${callerSpellings(caller)}::text[])
      OR c.contact_id = (SELECT me.contact_id FROM voice_calls me WHERE me.account_id = c.account_id AND me.id = ${callId}::uuid))`);

/** Runs `work` in a savepoint: a fault undoes only that, and gives null. */
async function guarded<T>(tx: TenantTransaction, what: 'choice' | 'task', work: () => Promise<T>): Promise<T | null> {
  await tx.$executeRaw`SAVEPOINT voice_fallback`;
  try {
    const result = await work();
    await tx.$executeRaw`RELEASE SAVEPOINT voice_fallback`;
    return result;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_fallback`;
    console.error('[voice] fallback failed', { what, error: errorName(error) });
    return null;
  }
}

/**
 * Whether the calling balance or a limit is used up, by the measure of the balance notices. Asked without a lock, only for a forward: a gate before
 * the money (voice off, no agent, a paused line) must not give a workspace without money free calls. A busy refusal has passed the money gate.
 */
async function outOfMoney(tx: TenantTransaction, accountId: string, facts: LineFacts, code: FallbackCode): Promise<boolean> {
  if (!facts.paying || code === 'workspace_busy' || code === 'platform_busy') return false;
  const price = await walletMinutePrice(tx);
  if (price === null) return false;
  const { free, dayLeft, monthLeft } = await walletMoney(tx, accountId);
  return affordableSeconds(Math.min(free, dayLeft, monthLeft), price) < MIN_SHORT_CALL_SECONDS;
}

/** Null: the caller gets nothing and no task is made. `mode` null: too many messages this minute, only the task. */
async function choose(tx: TenantTransaction, call: FallbackCall, code: FallbackCode): Promise<{ mode: 'message' | 'forward' | null; facts: FallbackFacts } | null> {
  const { accountId, lineId, callId } = call;
  // Asked for every code: an earlier gate (a paused line, a busy platform) must not open a way around a suspension or a missing plan.
  const suspended = await suspensionReason(tx, accountId);
  if (suspended !== null && suspended !== 'billing') return null;
  const facts = await fallbackFacts(tx, call);
  let mode: 'message' | 'forward' | null = 'message';
  if (FALLBACK_RULES[code] === 'forward' && facts.forward_to !== null && !facts.own_caller && suspended === null
    && (await getEntitlements(tx, accountId)).features.voice_agent && !(await rentRefusal(tx, accountId, lineId)) && !(await outOfMoney(tx, accountId, facts, code))) mode = 'forward';

  // Until the transaction ends: two calls at once must see each other's forward and task. What follows are statements of their own.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice_fallback:${lineId}`}))`;
  if (mode === 'forward') {
    const again = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_calls c
      WHERE c.account_id = ${accountId}::uuid AND c.line_id = ${lineId}::uuid AND c.fallback = 'forward'
        AND c.started_at > now() - make_interval(secs => ${FORWARD_AGAIN_SECONDS}::int) AND ${sameCaller(call)} LIMIT 1`;
    if (again.length || !(await checkRateLimit(`voice:fallback:forward:${lineId}:${facts.today}`, FORWARD_RATE)).success) mode = 'message';
  }
  if (mode === 'message' && !((await checkRateLimit(`voice:fallback:message:${lineId}`, FALLBACK_LINE_MESSAGE_RATE)).success
    && (await checkRateLimit('voice:fallback:message', FALLBACK_MESSAGE_RATE)).success)) mode = null;
  if (mode) await tx.$executeRaw`UPDATE voice_calls SET fallback = ${mode} WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid`;
  return { mode, facts };
}

/**
 * One open task per line and caller in 24 hours; for hidden numbers one in 24 hours, open or not, because nobody can call back. The call it is
 * tied to leads staff to the number, and takes the task along when the caller is erased. A task the AI made belongs to an answered call.
 */
async function openTask(tx: TenantTransaction, call: FallbackCall): Promise<void> {
  const { accountId, lineId, callId, caller } = call;
  const [me] = await tx.$queryRaw<{ contact_id: string | null; exists: boolean }[]>`SELECT m.contact_id::text, EXISTS (
      SELECT 1 FROM tasks t JOIN voice_calls c ON c.account_id = t.account_id AND c.id = t.voice_call_id
      WHERE t.account_id = m.account_id AND t.created_at > now() - interval '24 hours' AND (t.status = 'open' OR ${caller === null}::boolean)
        AND c.line_id = ${lineId}::uuid AND c.answered_at IS NULL AND ${sameCaller(call)}) AS exists
    FROM voice_calls m WHERE m.account_id = ${accountId}::uuid AND m.id = ${callId}::uuid`;
  if (!me.exists) await createTask(tx, accountId, null, { title: TASK_TITLE, contact_id: me.contact_id }, callId);
}

/** Decides and stores what the caller of a call that was just refused gets, and opens the task. Null: nothing, as without this feature. */
export async function fallbackTx(tx: TenantTransaction, call: FallbackCall, code: FallbackCode): Promise<VoiceFallback | null> {
  const chosen = await guarded(tx, 'choice', () => choose(tx, call, code));
  if (!chosen) return null;
  if (chosen.mode !== 'forward') await guarded(tx, 'task', () => openTask(tx, call));
  return chosen.mode && fallbackReply(chosen.mode, chosen.facts, call.caller !== null);
}

/** The answer a refused call got, when it was refused less than REPEAT_SECONDS ago: its reply may be lost. Writes nothing. Null: no such refusal. */
export async function repeatedRefusal(tx: TenantTransaction, call: FallbackCall): Promise<{ refused: FallbackCode; fallback: VoiceFallback | null } | null> {
  const [row] = await tx.$queryRaw<{ end_reason: string; fallback: 'message' | 'forward' | null }[]>`SELECT end_reason, fallback FROM voice_calls
    WHERE account_id = ${call.accountId}::uuid AND id = ${call.callId}::uuid AND status = 'missed' AND ended_at > now() - make_interval(secs => ${REPEAT_SECONDS}::int)
      AND end_reason = ANY(${Object.keys(FALLBACK_RULES)}::text[])`;
  if (!row) return null;
  return { refused: row.end_reason as FallbackCode, fallback: row.fallback && fallbackReply(row.fallback, await fallbackFacts(tx, call), call.caller !== null) };
}
