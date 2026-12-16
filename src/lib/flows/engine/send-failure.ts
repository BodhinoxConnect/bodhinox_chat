// Flow engine: the Failed path of a message step (v1.3-f, FLOW_SEND_FAILURE_PATH_ENABLED).
//
// When a step's message is definitely refused, the run continues at config.failure_next with
// last_error_code set, instead of ending 'failed'. Rules:
//  1. Switch off, or the port not connected: null before any query, so the caller behaves as before.
//  2. Only an allow-list of definite refusals diverts (sendFailureCode). An unclear outcome
//     (UncertainDispatchError), a paused bot, an opted-out contact, a lost lease, a staging refusal and
//     every error not listed never do. A throughput limit reaches here only after the automatic
//     retries (lib/jobs/dispatch-retry.ts) are used up.
//  3. The step's own outbound intents are checked again first: an 'unknown' or 'dispatching' one, or an
//     'accepted' one for this very send (a job re-run after a crash), means the message may have gone
//     out, so the path is not taken. A failing check never diverts either.
//  4. The failed step is never sent again. Backup messages are ordinary steps on the failure branch and
//     use their own intent keys.
// Events and the variable carry reason codes and ids only, never Meta's text.
// Never throws. Must not be imported by ./failure or ./control (they run after a run has ended).
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import type { Channel } from '@/lib/channels/capabilities';
import { windowOpenUntil } from '../conditions/system';
import { flowSendFailurePathEnabled } from '../send-failure-flag';
import { SEND_FAILURE_PATH_REASON, SEND_FAILURE_VAR, WINDOW_PRECHECK_NODE_TYPES, sendFailureNext } from '../send-failure-port';
import type { FlowNodeRow, FlowRunRow } from '../types';
import { setRunVars } from './commerce';
import { type AdminClient, logEvent } from './run';

const CODE = /^[a-z0-9_]{1,64}$/;

/** Instagram refusals raised before anything was sent. */
const INSTAGRAM_CODES: Record<string, string> = {
  instagram_window_closed: 'window_closed',
  instagram_token_invalid: 'instagram_token_invalid',
  instagram_permission_missing: 'instagram_permission_missing',
  instagram_account_disconnected: 'instagram_account_disconnected',
  channel_not_supported: 'channel_not_supported',
  contact_blocked: 'contact_blocked',
  invalid_request: 'invalid_request',
};
const COMMERCE_CODES = new Set(['invalid_message', 'contact_blocked', 'no_address', 'number_unavailable', 'no_catalog', 'product_not_found']);

/** Meta codes for "something went wrong / try later" (1, 2, 131000): not a clear refusal even on a 4xx. */
const UNCLEAR_META_CODES = new Set([1, 2, 131000]);

/** A refusal's reason code, or null when the error is not a definite refusal. Matched by error name, so a test double or second copy of a class still counts. */
export function sendFailureCode(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const { code, httpStatus } = err as Error & { code?: unknown; httpStatus?: unknown };
  const raw = ((): string | null => {
    switch (err.name) {
      case 'MetaApiError':
        // 408 is a timeout: the request may have been acted on.
        if (typeof httpStatus !== 'number' || httpStatus < 400 || httpStatus >= 500 || httpStatus === 408) return null;
        if (!Number.isInteger(code)) return 'meta_error';
        return UNCLEAR_META_CODES.has(code as number) ? null : `meta_${code as number}`;
      case 'NoNumberError': return 'no_number';
      case 'ChannelUnavailableError': return 'channel_not_supported';
      case 'InstagramGraphInputError': return 'instagram_input';
      case 'InstagramError': return typeof code === 'string' && Object.hasOwn(INSTAGRAM_CODES, code) ? INSTAGRAM_CODES[code] : null;
      case 'CommerceSendError':
        if (code === 'window_closed') return code;
        return typeof code === 'string' && COMMERCE_CODES.has(code) ? `commerce_${code}` : null;
      case 'FormSendError':
        if (code === 'window_closed') return code;
        return typeof code === 'string' && code !== 'conversation_not_found' ? `form_${code}` : null;
      default: return null;
    }
  })();
  if (raw === null) return null;
  return CODE.test(raw) ? raw : 'send_refused';
}

/** Whether a message of this step may have gone out (rule 3). True when the check itself fails. */
async function mayHaveBeenSent(run: FlowRunRow, node: FlowNodeRow): Promise<boolean> {
  // starts_with, not LIKE: node keys contain "_", which LIKE treats as a wildcard.
  const prefix = `${run.account_id}:flow:${run.id}:${node.node_key}:`;
  const thisSend = `${prefix}${run.transition_seq ?? 0}:${run.reprompt_count}`;
  try {
    const rows = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
      SELECT 1 FROM outbound_intents WHERE account_id=${run.account_id}::uuid
        AND ((status IN ('unknown','dispatching') AND starts_with(idempotency_key, ${prefix}))
          OR (status='accepted' AND idempotency_key=${thisSend})) LIMIT 1`, getWorkerPrisma());
    return rows.length > 0;
  } catch {
    return true;
  }
}

/** Takes the step's Failed path for `code`: logs it, stores last_error_code and returns the next step; null when the run must behave as before. */
export async function takeSendFailurePath(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, code: string): Promise<string | null> {
  const next = sendFailureNext(node);
  if (!next || !flowSendFailurePathEnabled()) return null;
  if (await mayHaveBeenSent(run, node)) return null;
  await logEvent(db, run.id, 'error', node.node_key, { reason: SEND_FAILURE_PATH_REASON, code, node_type: node.node_type, to: next });
  try {
    await setRunVars(db, run, { [SEND_FAILURE_VAR]: code });
  } catch {
    await logEvent(db, run.id, 'error', node.node_key, { reason: 'send_failure_var_failed' });
  }
  return next;
}

/** The step's send threw `err`: where the run continues, or null to end it as before. */
export async function divertSendFailure(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, err: unknown): Promise<string | null> {
  const code = sendFailureCode(err);
  return code ? takeSendFailurePath(db, run, node, code) : null;
}

/**
 * WhatsApp only: the customer's 24-hour window is checked before a free-form step with a connected
 * Failed port, because Meta usually accepts such a message and reports the refusal later by webhook,
 * when the run has moved on. A click-to-WhatsApp ad's longer window is not modelled. A failed read
 * counts as open: the step sends as before.
 */
export async function windowClosedFailurePath(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, channel: Channel): Promise<string | null> {
  if (channel !== 'whatsapp' || !run.conversation_id || !WINDOW_PRECHECK_NODE_TYPES.has(node.node_type)) return null;
  if (!sendFailureNext(node) || !flowSendFailurePathEnabled()) return null;
  const conversationId = run.conversation_id;
  try {
    const [row] = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<{ last_customer_at: Date | null }[]>`
      SELECT max(m.created_at) AS last_customer_at FROM messages m
      WHERE m.account_id=${run.account_id}::uuid AND m.conversation_id=${conversationId}::uuid AND m.sender_type='customer'`, getWorkerPrisma());
    if (windowOpenUntil('whatsapp', row?.last_customer_at ? new Date(row.last_customer_at) : null, null, new Date())) return null;
  } catch {
    return null;
  }
  return takeSendFailurePath(db, run, node, 'window_closed');
}
