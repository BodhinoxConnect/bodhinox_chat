// ============================================================
// POST /api/v1/broadcasts — launch a template broadcast
// (scope: broadcasts:send).
//
// Body:
//   {
//     "name": "July promo",                 // optional label
//     "template_name": "promo_july",        // required, approved template
//     "template_language": "en_US",         // optional (default en_US)
//     "phone_number_id": "1234567890",      // optional Meta phone number id to send from (default: the workspace's default number)
//     "confirmation": "confirm_...",         // from POST /api/v1/broadcasts/prepare; required for a key with an access level (backlog 290)
//     "recipients": [                        // required, 1..1000
//       { "to": "+14155550123", "params": ["Jane"] },
//       { "to": "+14155550124" }
//     ]
//   }
//
// The broadcast, its recipient rows and the dispatch job commit together
// before the 202; the worker does the Meta fan-out. Poll
// `GET /api/v1/broadcasts/{id}` for progress.
//
// Response (202):
//   { "data": { "broadcast_id", "status": "sending",
//               "total_recipients", "accepted", "rejected" } }
// ============================================================

import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';
import { broadcastState, readBroadcastRequest, settleRecipients } from '@/lib/api/v1/broadcast-request';
import { assertSameState, claimConfirmation, keepConfirmationResult, takeConfirmation } from '@/lib/api/v1/confirmations';
import { ApiError, ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveAuditUserId, ContactError } from '@/lib/api/v1/contacts';
import {
  createBroadcast,
  BroadcastError,
} from '@/lib/whatsapp/broadcast-core';

export const POST = withApiLog('/api/v1/broadcasts', async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const confirmation = await takeConfirmation(ctx, 'campaign', '', body);
    // Backlog 290: a repeat of a used confirmation gets the campaign it started.
    if (confirmation?.result) return ok(confirmation.result, 202);

    const params = readBroadcastRequest(body);
    const auditUserId = await resolveAuditUserId(ctx.db, ctx.accountId);
    const answer = (broadcastId: string, accepted: number, rejected: number) => ({
      broadcast_id: broadcastId,
      status: 'sending',
      total_recipients: accepted,
      accepted,
      rejected,
    });
    if (confirmation) {
      // Used up, compared with the preview and answered in the transaction that queues the campaign.
      params.onQueue = async (tx, checked) => {
        await claimConfirmation(tx, ctx.accountId, confirmation.id);
        const { people, leftOut } = await settleRecipients(tx, ctx.accountId, auditUserId, params.recipients);
        assertSameState(confirmation, broadcastState(checked, people));
        // Counted as for a campaign without a confirmation: a number given twice is not a rejected one.
        const rejected = leftOut.filter(({ reason }) => reason !== 'duplicate').length;
        return { deduped: people, rejected, done: (id) => keepConfirmationResult(tx, ctx.accountId, confirmation.id, answer(id, people.length, rejected)) };
      };
    }

    try {
      const plan = await createBroadcast(ctx.db, ctx.accountId, auditUserId, params);
      return ok(answer(plan.broadcastId, plan.planned.length, plan.rejected), 202);
    } catch (err) {
      // Of two at once the other one won: its campaign is the answer to both.
      if (!(err instanceof ApiError && err.code === 'confirmation_used')) throw err;
      const first = await takeConfirmation(ctx, 'campaign', '', body);
      if (first?.result) return ok(first.result, 202);
      throw err;
    }
  } catch (err) {
    if (err instanceof BroadcastError) {
      return fail(err.code, err.message, err.status);
    }
    if (err instanceof ContactError) {
      return fail(
        err.status === 400 ? 'bad_request' : 'internal',
        err.message,
        err.status
      );
    }
    return toApiErrorResponse(err);
  }
});
