/**
 * Runs one action of a live call, once per call and step (ca2-b).
 *
 * Locks: the contact, then the call, then the token, as a merge, an erasure and the other routes take them; the action's own
 * locks come last. The call's lock makes two requests with the same step wait for each other, and the row in
 * voice_action_runs is saved with what the action did, in one transaction: a repeat finds the first result.
 *
 * What cannot be in that transaction (a WhatsApp send, a tag, a pause) runs after it. The row then says 'started' until the end
 * is known. A process that dies in between leaves it so; the next request with that step finishes it, and a send whose outcome
 * nobody knows stays 'uncertain' and waits in Needs review. Nothing is sent again.
 *
 * The rows, the audit rows and the logs hold names, ids and codes, never what a caller said.
 */
import { z } from 'zod';
import { AppointmentError } from '@/lib/appointments/types';
import { getEntitlements, PlanLimitError } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import type { LockedCall, TokenRef } from '../call-tokens';
import { voiceConfirmation } from '../confirmation';
import { voiceActionsEnabled } from '../flag';
import { voiceGateRefusal } from '../inbound';
import { outsideVoiceGate, VoiceRefusal } from '../internal-http';
import { lockOrRefuse } from '../recording-upload';
import { isVoiceActionName, tasksAvailable, VOICE_ACTION_NAMES, voiceAction, type Features, type VoiceActionName } from './registry';
import { ActionRefused, type ActionContext, type ActionEnd, type ActionState } from './types';

/** Assumed, owner to confirm. A call that goes past these is stuck in a loop or being misused. */
export const MAX_RUNS_PER_CALL = 40;
export const MAX_WRITES_PER_CALL = 10;
/** A 'started' row younger than this belongs to a request that may still be working. */
export const STARTED_SECONDS = 30;

const STEP = /^[A-Za-z0-9_-]{1,64}$/;

/** `step`: the voice service's own key for one attempt to do one thing, new for every new wish of the caller. */
export const actionSchema = (name: VoiceActionName) => z.strictObject({ step: z.string().regex(STEP), input: voiceAction(name).input });
export type ActionBody = z.infer<ReturnType<typeof actionSchema>>;

export interface ActionReply {
  state: Exclude<ActionState, 'started'>;
  code: string;
  /** The booking, task or deal. */
  id: string | null;
  /** The step was done before: this is its first result. */
  replayed: boolean;
  data: object | null;
}

export interface SessionAction { name: VoiceActionName; description: string; input_schema: object; choices: object[] | null }

interface RunRow { id: string; action: string; state: ActionState; code: string; ref_id: string | null; young: boolean }

const WRITES = VOICE_ACTION_NAMES.filter((name) => voiceAction(name).write);

const inWorkspace = <T>(ref: TokenRef, fn: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId: ref.accountId, role: 'owner' }, fn, getWorkerPrisma());

/**
 * May this call be acted on? The one place that decides it. A phone call counts only once the phone company's own record
 * confirms it: until then somebody who stole the voice service's secret could have made it up (confirmation.ts).
 */
async function usableCall(tx: TenantTransaction, call: LockedCall): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ ended_at: Date | null; provider_confirmed_at: Date | null }[]>`SELECT ended_at, provider_confirmed_at
    FROM voice_calls WHERE account_id=${call.account_id}::uuid AND id=${call.id}::uuid`;
  if (!row) return false;
  const confirmation = voiceConfirmation({ channel: call.channel, ...row }, new Date(), null);
  return confirmation === 'confirmed' || confirmation === 'not_needed';
}

const allowedActions = async (tx: TenantTransaction, accountId: string, agentId: string | null): Promise<VoiceActionName[]> => {
  const [row] = await tx.$queryRaw<{ allowed_actions: string[] }[]>`SELECT allowed_actions FROM voice_agent_profiles
    WHERE account_id=${accountId}::uuid AND agent_id=${agentId}::uuid`;
  return (row?.allowed_actions ?? []).filter(isVoiceActionName);
};
const featuresOf = async (tx: TenantTransaction, accountId: string): Promise<Features> => (await getEntitlements(tx, accountId)).features;

/** The tools of the model, for `session`. A browser test gets all allowed ones: its writes are only played through. */
export async function sessionActions(tx: TenantTransaction, call: LockedCall, agentId: string): Promise<SessionAction[]> {
  if (!await usableCall(tx, call)) return [];
  const allowed = await allowedActions(tx, call.account_id, agentId);
  if (!allowed.length) return [];
  const features = await featuresOf(tx, call.account_id);
  if (!features.voice_agent) return [];
  const out: SessionAction[] = [];
  // In the order of the registry, so the model always sees the same list.
  for (const name of VOICE_ACTION_NAMES) {
    const def = voiceAction(name);
    if (!allowed.includes(name) || !def.available(features) || (def.contact && call.contact_id === null && call.channel !== 'web_test')) continue;
    out.push({
      name, description: def.description, input_schema: z.toJSONSchema(def.input, { io: 'input' }),
      choices: def.choices ? await def.choices(tx, call.account_id, call.contact_id) : null,
    });
  }
  return out;
}

interface Admitted { ctx: ActionContext; test: boolean; features: Features; existing: RunRow | undefined }

/** Every check that does not depend on the input, with the contact, the call and the token locked. */
async function admit(tx: TenantTransaction, ref: TokenRef, name: VoiceActionName, step: string): Promise<Admitted> {
  const { accountId } = ref;
  const [before] = await tx.$queryRaw<{ contact_id: string | null }[]>`SELECT c.contact_id::text FROM voice_call_tokens t
    JOIN voice_calls c ON c.account_id=t.account_id AND c.id=t.call_id WHERE t.id=${ref.tokenId}::uuid`;
  if (before?.contact_id) await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id=${accountId}::uuid AND id=${before.contact_id}::uuid FOR KEY SHARE`;
  const { call, token } = await lockOrRefuse(tx, ref, 'actions');
  // Merged or erased while we waited: the caller asks again and gets the contact that is there now.
  if (call.contact_id !== (before?.contact_id ?? null)) throw new VoiceRefusal(503, 'busy');
  if (!voiceActionsEnabled() || !aiDeploymentEnabled()) throw new VoiceRefusal(409, 'voice_off');
  if (call.status === 'ringing' || call.status === 'dialing') throw new VoiceRefusal(409, 'not_answered');
  if (call.status !== 'in_progress') throw new VoiceRefusal(409, 'call_closed');
  const refused = await voiceGateRefusal(tx, accountId, token.agent_id);
  if (refused) throw new VoiceRefusal(409, refused);
  if (!await usableCall(tx, call)) throw new VoiceRefusal(409, 'not_confirmed');
  if (!(await allowedActions(tx, accountId, token.agent_id)).includes(name)) throw new VoiceRefusal(403, 'action_not_allowed');

  const [existing] = await tx.$queryRaw<RunRow[]>`SELECT id::text, action, state, code, ref_id::text,
      updated_at > clock_timestamp() - make_interval(secs => ${STARTED_SECONDS}::int) AS young
    FROM voice_action_runs WHERE account_id=${accountId}::uuid AND call_id=${call.id}::uuid AND step=${step}`;
  if (existing && existing.action !== name) throw new VoiceRefusal(409, 'step_used');
  const def = voiceAction(name);
  if (!existing) {
    const [used] = await tx.$queryRaw<{ runs: number; writes: number; same: number }[]>`SELECT count(*)::int AS runs,
        (count(*) FILTER (WHERE action = ANY(${WRITES as string[]}::text[])))::int AS writes, (count(*) FILTER (WHERE action = ${name}))::int AS same
      FROM voice_action_runs WHERE account_id=${accountId}::uuid AND call_id=${call.id}::uuid`;
    if (used.runs >= MAX_RUNS_PER_CALL || (def.write && used.writes >= MAX_WRITES_PER_CALL) || (def.perCall !== undefined && used.same >= def.perCall)) {
      throw new VoiceRefusal(409, 'action_limit');
    }
  }
  const features = await featuresOf(tx, accountId);
  const [chat] = call.contact_id === null ? [] : await tx.$queryRaw<{ id: string }[]>`SELECT v.id::text FROM conversations v
    LEFT JOIN voice_calls c ON c.account_id=v.account_id AND c.id=${call.id}::uuid AND c.conversation_id=v.id
    WHERE v.account_id=${accountId}::uuid AND v.contact_id=${call.contact_id}::uuid AND v.channel='whatsapp'
    ORDER BY (c.id IS NOT NULL) DESC, v.last_message_at DESC NULLS LAST, v.id LIMIT 1`;
  return {
    ctx: { accountId, callId: call.id, step, contactId: call.contact_id, conversationId: chat?.id ?? null, tasks: tasksAvailable(features) },
    test: call.channel === 'web_test', features, existing,
  };
}

/** The code of a refusal the function gave on purpose; null for a failure, which must stay a failure. */
function refusalCode(error: unknown): string | null {
  if (error instanceof ActionRefused || error instanceof AppointmentError) return error.code;
  // The plan or the workspace changed while we worked.
  return error instanceof PlanLimitError ? 'feature_off' : null;
}

/** Audit rows name the call, the contact and the record. Only for what changes something. */
const audit = (tx: TenantTransaction, ctx: ActionContext, action: string, end: { state: string; code: string }, id: string | null) =>
  tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata) VALUES(${ctx.accountId}::uuid, NULL, 'voice.action', ${ctx.callId},
    ${JSON.stringify({ call_id: ctx.callId, contact_id: ctx.contactId, action, state: end.state, code: end.code, id })}::jsonb)`;

export async function runVoiceAction(ref: TokenRef, name: VoiceActionName, { step, input }: ActionBody): Promise<ActionReply> {
  const def = voiceAction(name);
  let prepared: unknown;
  if (def.prepare) {
    // Checked before it, so nothing is asked of a calendar for a call that may not act; and again below, after it.
    const { existing, test } = await inWorkspace(ref, (tx) => admit(tx, ref, name, step));
    if (!(def.write && (existing || test))) prepared = await outsideVoiceGate(() => def.prepare!(ref.accountId, input));
  }

  const first = await inWorkspace(ref, async (tx): Promise<{ ctx: ActionContext; runId: string; reply: ActionReply | null; refId: string | null }> => {
    const { ctx, test, features, existing } = await admit(tx, ref, name, step);
    const data = (state: string, id: string | null) => (state === 'done' && id && def.describe ? def.describe(tx, ctx.accountId, id) : null);
    if (existing && def.write) {
      if (existing.state === 'started' && existing.young) throw new VoiceRefusal(503, 'busy');
      const { state, code, ref_id } = existing;
      return {
        ctx, runId: existing.id, refId: ref_id,
        reply: state === 'started' || state === 'uncertain' ? null : { state, code, id: ref_id, replayed: true, data: await data(state, ref_id) },
      };
    }

    let end: { state: ActionState; code: string } = { state: 'simulated', code: 'test_call' };
    let id: string | null = null, found: object | null = null;
    // A browser test reads, but changes nothing: no booking, no task, no message.
    if (!(test && def.write)) {
      await tx.$executeRaw`SAVEPOINT voice_action`;
      try {
        if (def.contact && ctx.contactId === null) throw new ActionRefused('no_contact');
        if (!def.available(features)) throw new ActionRefused('feature_off');
        const acted = await def.act(tx, ctx, input, prepared);
        end = { state: def.after ? 'started' : 'done', code: acted.code };
        id = acted.id ?? null;
        found = acted.data ?? await data('done', id);
      } catch (error) {
        const code = refusalCode(error);
        if (code === null) throw error;
        // What the function wrote before it refused goes; the row of the refusal stays.
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_action`;
        end = { state: 'refused', code };
      }
    }
    // A read is answered afresh each time, and counts once per step.
    let runId = existing?.id;
    if (!runId) {
      [{ id: runId }] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO voice_action_runs(account_id, call_id, step, action, state, code, ref_id)
        VALUES(${ctx.accountId}::uuid, ${ctx.callId}::uuid, ${step}, ${name}, ${end.state}, ${end.code}, ${id}::uuid) RETURNING id::text`;
      if (def.write && end.state !== 'started') await audit(tx, ctx, name, end, id);
    }
    return { ctx, runId, refId: id, reply: end.state === 'started' ? null : { state: end.state, code: end.code, id, replayed: false, data: found } };
  });
  if (first.reply) return first.reply;

  const end: ActionEnd = await def.after!(first.ctx, input);
  await inWorkspace(ref, async (tx) => {
    // Only forwards: of two requests that finish the same step, a known end is never replaced by an unknown one.
    const changed = await tx.$executeRaw`UPDATE voice_action_runs SET state=${end.state}, code=${end.code}
      WHERE account_id=${ref.accountId}::uuid AND id=${first.runId}::uuid AND state IN ('started','uncertain') AND state <> ${end.state}`;
    if (changed) await audit(tx, first.ctx, name, end, first.refId);
  });
  return { ...end, id: first.refId, replayed: false, data: null };
}
