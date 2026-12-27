// The AI voice service, played by the tests (ca1-b): signs requests to the real /api/internal/voice/* handlers, and sets
// up a workspace whose line the AI answers. Used by the database tests of src/lib/voice and by worker-db-routes. Setup
// rows are written by the fixture's owner connection; everything probed goes through the real routes and roles.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { createClaim } from '@/lib/voice/call-tokens';
import { signVoiceRequest, VOICE_SIGNATURE_HEADER, voicePath } from '@/lib/voice/internal-auth';
import type { VoiceRoute } from '@/lib/voice/limits';
import { FIXTURE_ORIGIN, fixtureOwnerPool, type TenantFixture } from './fixtures';

export const VOICE_TEST_SECRET = 'test-voice-secret-000000000000000000000000000000';

export const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
  (await fixtureOwnerPool().query(sql, args)).rows as T[];

const HANDLERS: Record<VoiceRoute, () => Promise<{ POST: (request: Request) => Promise<Response> }>> = {
  claim: () => import('@/app/api/internal/voice/claim/route'),
  inbound: () => import('@/app/api/internal/voice/inbound/route'),
  session: () => import('@/app/api/internal/voice/session/route'),
  knowledge: () => import('@/app/api/internal/voice/knowledge/route'),
  turns: () => import('@/app/api/internal/voice/turns/route'),
  metrics: () => import('@/app/api/internal/voice/metrics/route'),
  'recording-url': () => import('@/app/api/internal/voice/recording-url/route'),
  finish: () => import('@/app/api/internal/voice/finish/route'),
  actions: async () => {
    const { POST } = await import('@/app/api/internal/voice/actions/[name]/route');
    return { POST: (request) => POST(request, { params: Promise.resolve({ name: new URL(request.url).pathname.split('/').at(-1)! }) }) };
  },
};
/** A route, or one action by its name. */
export type VoicePath = VoiceRoute | `actions/${string}`;
const routeOf = (path: VoicePath) => path.split('/')[0] as VoiceRoute;

export const nonce = () => randomBytes(16).toString('base64url');

/** What the tests sent or got back and no log may hold: numbers, words, claims, tokens, one-time numbers, addresses, ids of LiveKit. */
const privateValues = new Set<string>();
const PRIVATE_FIELDS = new Set(['title', 'reason', 'text', 'question', 'facts', 'caller_number', 'dialled_number', 'transfer_to', 'failed_text', 'claim', 'content', 'query', 'livekit_call_id', 'trunk_id', 'token', 'upload_url', 'instructions', 'sha256']);
function notePrivate(value: unknown, field = ''): void {
  if (typeof value === 'string') {
    // Shorter ones ("turn 0" is the shortest that counts) would be found in ordinary words.
    if (PRIVATE_FIELDS.has(field) && value.length >= 6) privateValues.add(value.replace(/^\+/, ''));
  } else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) notePrivate(inner, Array.isArray(value) ? field : key);
}
/** The private values since resetVoice() that `logged` holds. Must be empty, after every path. */
export const privateIn = (logged: string): string[] => [...privateValues].filter((value) => logged.includes(value));

/** A signed request, ready to send (twice, for a replay). */
export function voiceRequest(route: VoicePath, body: unknown, token: string | null = null, headers: Record<string, string> = {}): Request {
  const raw = JSON.stringify(body), once = nonce();
  notePrivate(body);
  notePrivate({ token: once });
  notePrivate({ token });
  const path = voicePath(route as VoiceRoute);
  return new Request(`${FIXTURE_ORIGIN}${path}`, {
    method: 'POST', body: raw,
    headers: {
      'content-type': 'application/json',
      [VOICE_SIGNATURE_HEADER]: signVoiceRequest({ secret: VOICE_TEST_SECRET, t: Math.floor(Date.now() / 1000), nonce: once, path, body: raw, token }),
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
  });
}
export async function sendVoice(route: VoicePath, request: Request) {
  const response = await (await HANDLERS[routeOf(route)]()).POST(request);
  // Any reply shape: the tests assert the fields.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = await response.json() as any;
  notePrivate(body);
  return { status: response.status, body, headers: response.headers };
}
export const postVoice = (route: VoicePath, body: unknown, token: string | null = null, headers?: Record<string, string>) =>
  sendVoice(route, voiceRequest(route, body, token, headers));

export type VoiceTenant = TenantFixture & { agentId: string; lineId: string; number: string; trunk: string };

const digits = (n: number) => Array.from({ length: n }, () => randomInt(10)).join('');

/** An enabled agent on an active line, voice on with recording, and the plan feature. */
export async function setUpVoice(t: TenantFixture): Promise<VoiceTenant> {
  const a = t.accountId, number = `9180${digits(8)}`, trunk = `ST_${randomBytes(6).toString('hex')}`;
  await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES($1, '{"voice_agent":true}', '{}', 'voice api test', 'ops@example.invalid')`, [a]);
  const [{ id: agentId }] = await q<{ id: string }>(`INSERT INTO ai_agents(account_id, name, instructions, enabled, is_default)
    VALUES($1, 'Phone agent', 'Answer politely.', true, true) RETURNING id::text`, [a]);
  await q("INSERT INTO voice_agent_profiles(account_id, agent_id, enabled, greeting) VALUES($1, $2, true, 'Namaste')", [a, agentId]);
  await q('INSERT INTO voice_settings(account_id, enabled, consent_confirmed_at) VALUES($1, true, now())', [a]);
  const [{ id: lineId }] = await q<{ id: string }>(`INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id, status, agent_id)
    VALUES($1, 'Front desk', $2, $3, 'active', $4) RETURNING id::text`, [a, number, trunk, agentId]);
  return { ...t, agentId, lineId, number, trunk };
}

/** ca3-d1: what a test stubs as VOICE_TERMS_VERSION. The text is not in the repo: the test mocks src/lib/voice/terms-text.ts too. */
export const VOICE_TEST_TERMS = 'test-1';
/** The owner accepted the calling terms: a customer's line needs it to go live. */
export const acceptTerms = (t: TenantFixture, version = VOICE_TEST_TERMS) =>
  q('INSERT INTO voice_terms_acceptances(account_id, version, accepted_by) VALUES($1, $2, $3)', [t.accountId, version, t.users.owner.userId]);

/** Everything a test may have changed, back to setUpVoice(); calls, recordings and shared rate counts removed. */
export async function resetVoice(tenants: VoiceTenant[]): Promise<void> {
  const ids = tenants.map((t) => t.accountId);
  privateValues.clear();
  for (const table of ['voice_calls', 'voice_call_recordings', 'account_lifecycle', 'account_subscriptions'])
    await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [ids]);
  await q('UPDATE accounts SET is_demo = false WHERE id = ANY($1::uuid[]) AND is_demo', [ids]);
  await q("UPDATE account_entitlement_overrides SET features = '{\"voice_agent\":true}' WHERE account_id = ANY($1::uuid[])", [ids]);
  await q("UPDATE voice_settings SET enabled = true, recording_mode = 'on', consent_confirmed_at = now() WHERE account_id = ANY($1::uuid[])", [ids]);
  await q("UPDATE voice_agent_profiles SET enabled = true, allowed_actions = '{}' WHERE account_id = ANY($1::uuid[])", [ids]);
  await q('UPDATE ai_agents SET enabled = true WHERE id = ANY($1::uuid[])', [tenants.map((t) => t.agentId)]);
  for (const t of tenants) await q("UPDATE voice_lines SET status = 'active', agent_id = $2 WHERE id = $1", [t.lineId, t.agentId]);
  // Shared counts of a minute (platform, line): the test database is disposable and has one user at a time.
  await q('DELETE FROM auth_rate_limits');
}

export const inboundBody = (t: VoiceTenant, change: object = {}) => ({
  livekit_call_id: `SCL_${randomBytes(6).toString('hex')}`, provider_call_id: null, trunk_id: t.trunk, dialled_number: `+${t.number}`,
  caller_number: `+9170${digits(8)}`, agent_instance_id: nonce(), attempt: 1, service_version: 'test-1', ...change,
});

export interface GrantedCall { token: string; callId: string; livekitCallId: string }
/** A granted inbound call, still ringing. */
export async function grantCall(t: VoiceTenant, change: object = {}): Promise<GrantedCall> {
  const body = inboundBody(t, change);
  const reply = await postVoice('inbound', body);
  if (reply.status !== 200) throw new Error(`inbound was refused: ${reply.body.error}`);
  const [{ id }] = await q<{ id: string }>('SELECT id::text FROM voice_calls WHERE account_id = $1 AND livekit_call_id = $2', [t.accountId, body.livekit_call_id]);
  return { token: reply.body.token, callId: id, livekitCallId: body.livekit_call_id };
}

/** A call made by the app (a browser test unless `channel` says otherwise), with its unused claim. */
export async function claimedCall(t: VoiceTenant, channel = 'web_test', outbound = false): Promise<{ callId: string; claim: string }> {
  return withTenant({ accountId: t.accountId, role: 'owner' }, async (tx) => {
    const [call] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO voice_calls(account_id, channel, direction, purpose, status, agent_id, livekit_call_id, max_call_seconds)
      VALUES(${t.accountId}::uuid, ${channel}, ${outbound ? 'outbound' : 'inbound'}, ${outbound ? 'service' : 'inbound'}, ${outbound ? 'dialing' : 'ringing'},
        ${t.agentId}::uuid, ${`${outbound ? 'out' : 'app'}_${randomUUID()}`}, 300) RETURNING id::text`;
    const { claim } = await createClaim(tx, { callId: call.id, agentId: t.agentId });
    return { callId: call.id, claim };
  }, getWorkerPrisma());
}

/** A call we make (ca3-c) whose agent has its token: still dialing, nobody phoned. */
export async function outboundCall(t: VoiceTenant): Promise<{ callId: string; claim: string; token: string }> {
  const made = await claimedCall(t, 'pstn', true);
  const reply = await postVoice('claim', { claim: made.claim, service_version: 'test-1' });
  if (reply.status !== 200) throw new Error(`claim was refused: ${reply.body.error}`);
  return { ...made, token: reply.body.token };
}
export const ready = (key = 'ready') => ({ key, kind: 'ready', code: null, value_ms: null, at_ms: Date.now() });

export const turn = (seq: number, content = `turn ${seq}`, change: object = {}) => ({
  seq, speaker: seq % 2 ? 'agent' : 'caller', content, started_ms: seq * 500, ended_ms: seq * 500 + 400, language: 'en-IN', interrupted: false, ...change,
});
export const answered = (at = Date.now()) => ({ key: 'answered', kind: 'answered', code: null, value_ms: null, at_ms: at });
export const metrics = (caller: number, agent: number, change: object = {}) => ({
  caller_turns: caller, agent_turns: agent, interruptions: 0, first_reply_ms: 700, reply_p50_ms: 800, reply_p95_ms: 1_200, stop_p90_ms: null,
  stt_seconds: 30, tts_characters: 400, llm_input_tokens: 1_000, llm_output_tokens: 200, ...change,
});
export const finish = (change: object = {}) => ({
  outcome: 'ended', ended_by: 'caller', reason: 'caller_hung_up', answered_at_ms: null, ended_at_ms: Date.now(), duration_seconds: null,
  last_seq: -1, recording: 'none', ...change,
});
export const recording = (change: object = {}) => ({ content_type: 'audio/ogg', bytes: 500, sha256: 'ab'.repeat(32), ...change });

/** One valid body per route that takes a token. */
export const TOKEN_ROUTE_BODIES = {
  session: () => ({}), knowledge: () => ({ query: 'opening hours', k: 3 }), turns: () => ({ turns: [turn(0)], events: [] }),
  metrics: () => metrics(1, 1), 'recording-url': () => recording(), finish: () => finish(),
} as const satisfies Partial<Record<VoiceRoute, () => object>>;
export const TOKEN_ROUTES = Object.keys(TOKEN_ROUTE_BODIES) as (keyof typeof TOKEN_ROUTE_BODIES)[];
