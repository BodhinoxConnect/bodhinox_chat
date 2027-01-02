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
//     Nor is it taken when a person paused the bot, the workspace was suspended or the contact opted out
//     meanwhile (automatedSendStopReason), for example during the retry wait: the run ends as without the path.
//  4. The failed step is never sent again. Backup messages are ordinary steps on the failure branch and
//     use their own intent keys.
//  5. The event is the record of the decision (with the step's transition and attempt). A job re-run after a
//     crash reads it before the step (recordedFailurePath) and goes the same way: the step is not tried
//     again, the event is not repeated and the backup's own intent key stops a second backup.
// Events and the variable carry reason codes and ids only, never Meta's text.
// Never throws. Must not be imported by ./failure or ./control (they run after a run has ended).
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import type { ConversationChannel } from '@/lib/channels/capabilities';
import { automatedSendStopReason } from '@/lib/whatsapp/bot-pause';
import { windowOpenUntil } from '../conditions/system';
import { flowSendFailurePathEnabled } from '../send-failure-flag';
import { likePrefix } from '../replay';
import { SEND_FAILURE_PATH_REASON, SEND_FAILURE_VAR, SEND_FAILURE_VAR_REASON, WINDOW_PRECHECK_NODE_TYPES, sendFailureNext } from '../send-failure-port';
import type { FlowNodeRow, FlowRunRow } from '../types';
import { setRunVars } from './commerce';
import { notifyBlankMessage } from '@/lib/notifications/failure-alerts';
import { isMetaWindowRefusal } from '@/lib/instagram/graph';
import { BlankMessageError } from '@/lib/instagram/errors';
import { endRun } from './control';
import { openerAfterSkip } from './opener';
import { parkAfterLimit, StepStoppedError } from './limit-hold';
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
/** v2.3-g: Messenger refusals raised before Meta was asked (its answers are MetaApiErrors). */
const MESSENGER_CODES: Record<string, string> = {
  messenger_window_closed: 'window_closed',
  messenger_token_invalid: 'messenger_token_invalid',
  messenger_permission_missing: 'messenger_permission_missing',
  messenger_page_disconnected: 'messenger_page_disconnected',
  recipient_unavailable: 'recipient_unavailable',
  text_too_long: 'text_too_long',
  unsupported_media: 'unsupported_media',
  channel_not_supported: 'channel_not_supported',
  contact_blocked: 'contact_blocked',
  invalid_request: 'invalid_request',
};
const COMMERCE_CODES = new Set(['invalid_message', 'contact_blocked', 'no_address', 'number_unavailable', 'no_catalog', 'product_not_found']);

/** Meta codes for "something went wrong / try later" (1, 2, 131000): not a clear refusal even on a 4xx. */
const UNCLEAR_META_CODES = new Set([1, 2, 131000]);

/** Why a step sent nothing: its message was empty once the variables were filled in (backlog 267). */
export const BLANK_MESSAGE = 'blank_message';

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
      case 'TemplateSendRefusedError': return 'template_refused';
      case 'ChannelUnavailableError': return 'channel_not_supported';
      case 'InstagramGraphInputError': return 'instagram_input';
      case 'InstagramError': return typeof code === 'string' && Object.hasOwn(INSTAGRAM_CODES, code) ? INSTAGRAM_CODES[code] : null;
      case 'MessengerError':
      case 'MessengerNotSentError': return typeof code === 'string' && Object.hasOwn(MESSENGER_CODES, code) ? MESSENGER_CODES[code] : null;
      case 'WebchatFlowRefusal': return typeof code === 'string' ? `webchat_${code}` : null;
      case 'CommerceSendError':
        if (code === 'window_closed') return code;
        return typeof code === 'string' && COMMERCE_CODES.has(code) ? `commerce_${code}` : null;
      case 'FormSendError':
        if (code === 'window_closed') return code;
        return typeof code === 'string' && code !== 'conversation_not_found' ? `form_${code}` : null;
      // v2.3-b: refused by the provider or by the checks before it. "Too many calls" never gets here: its own job tries again.
      case 'SmsRefusedError': return typeof code === 'string' ? `sms_${code}` : null;
      default: return null;
    }
  })();
  if (raw === null) return null;
  return CODE.test(raw) ? raw : 'send_refused';
}

/** Whether a message of this step may have gone out (rule 3). True when the check itself fails. */
async function mayHaveBeenSent(run: FlowRunRow, node: FlowNodeRow): Promise<boolean> {
  // LIKE with an escaped prefix, as the other intent lookups: both arms are served by an index.
  const prefix = `${run.account_id}:flow:${run.id}:${node.node_key}:`;
  const thisSend = `${prefix}${run.transition_seq ?? 0}:${run.reprompt_count}`;
  try {
    const rows = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`
      SELECT 1 FROM outbound_intents WHERE account_id=${run.account_id}::uuid
        AND ((status IN ('unknown','dispatching') AND idempotency_key LIKE ${likePrefix(prefix)})
          OR (status='accepted' AND idempotency_key=${thisSend})) LIMIT 1`, getWorkerPrisma());
    return rows.length > 0;
  } catch {
    return true;
  }
}

/** Takes the step's Failed path for `code`: logs it, stores last_error_code and returns the next step; null when the run must behave as before. */
export async function takeSendFailurePath(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, code: string): Promise<string | null> {
  // Backlog 254: a skipped opener goes out after all, before any Failed path.
  const opener = code === 'window_closed' ? await openerAfterSkip(db, run, node) : null;
  if (opener) return opener;
  const next = sendFailureNext(node);
  if (!next || !flowSendFailurePathEnabled()) return null;
  if (run.conversation_id && await automatedSendStopReason(run.account_id, run.conversation_id)) return null;
  if (await mayHaveBeenSent(run, node)) return null;
  try {
    await logEvent(db, run.id, 'error', node.node_key, {
      reason: SEND_FAILURE_PATH_REASON, code, node_type: node.node_type, to: next,
      transition_seq: run.transition_seq ?? 0, reprompt_count: run.reprompt_count,
    });
  } catch {
    return null;
  }
  await storeCode(db, run, node, code);
  return next;
}

async function storeCode(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, code: string): Promise<void> {
  try {
    await setRunVars(db, run, { [SEND_FAILURE_VAR]: code });
  } catch {
    await logEvent(db, run.id, 'error', node.node_key, { reason: SEND_FAILURE_VAR_REASON }).catch(() => undefined);
  }
}

/**
 * Where the run continues when this very visit of the step already took its Failed path before the
 * worker died (rule 5), else null. Checked before the step does anything. A failed read is null: the
 * step's own intent then refuses a second send, as without the path.
 */
export async function recordedFailurePath(db: AdminClient, run: FlowRunRow, node: FlowNodeRow): Promise<string | null> {
  const next = sendFailureNext(node);
  if (!next || !flowSendFailurePathEnabled()) return null;
  let code: string | null;
  try {
    const [row] = await withTenant({ accountId: run.account_id, role: 'owner' }, (tx) => tx.$queryRaw<{ code: string | null }[]>`
      SELECT payload->>'code' AS code FROM flow_run_events
      WHERE account_id=${run.account_id}::uuid AND flow_run_id=${run.id}::uuid AND event_type='error' AND node_key=${node.node_key}
        AND payload->>'reason'=${SEND_FAILURE_PATH_REASON} AND payload->>'transition_seq'=${String(run.transition_seq ?? 0)}
        AND payload->>'reprompt_count'=${String(run.reprompt_count)} LIMIT 1`, getWorkerPrisma());
    if (!row) return null;
    code = row.code;
  } catch {
    return null;
  }
  if (code) await storeCode(db, run, node, code);
  return next;
}

/**
 * The step's send threw `err`: where the run continues, or null to end it as before. Refused only because Instagram limits the account:
 * the step waits and is tried again (StepStoppedError, caught by advanceFromNodeKey). Nothing left to send once the variables were filled
 * in (backlog 267): owners and admins are told which step, and a step without a Failed path ends the run with that reason.
 */
export async function divertSendFailure(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, err: unknown): Promise<string | null> {
  await parkAfterLimit(db, run, node, err);
  const blank = err instanceof BlankMessageError;
  if (blank) {
    await logEvent(db, run.id, 'error', node.node_key, { reason: BLANK_MESSAGE });
    await notifyBlankMessage({ accountId: run.account_id, kind: 'flow', sourceId: run.flow_id, stepType: node.node_type });
  }
  // Meta's own "window closed" counts too, but only for going back to a skipped opener.
  const opener = isMetaWindowRefusal(err) ? await openerAfterSkip(db, run, node) : null;
  if (opener) return opener;
  const code = sendFailureCode(err);
  const next = code ? await takeSendFailurePath(db, run, node, code) : null;
  if (!blank || next) return next;
  await endRun(db, run.id, 'failed', BLANK_MESSAGE);
  throw new StepStoppedError({ outcome: 'completed' });
}

/**
 * WhatsApp only: the customer's 24-hour window is checked before a free-form step with a connected
 * Failed port, because Meta usually accepts such a message and reports the refusal later by webhook,
 * when the run has moved on. On Instagram the engine asks instagramAutomatedWindowOpen before the step, which also counts a tap on
 * a ref link (A06). A click-to-WhatsApp ad's longer window is not modelled. A failed read
 * counts as open: the step sends as before.
 */
export async function windowClosedFailurePath(db: AdminClient, run: FlowRunRow, node: FlowNodeRow, channel: ConversationChannel): Promise<string | null> {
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
