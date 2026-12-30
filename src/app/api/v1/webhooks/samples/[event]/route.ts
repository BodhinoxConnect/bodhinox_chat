// GET /api/v1/webhooks/samples/{event}: an example delivery with fake data, in the real envelope (scope: webhooks:manage).
// Nothing is read, sent or queued. A CRM, ticket or comment event is a 404 while it cannot be subscribed to,
// like an unknown one.
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { isPaymentSwitchEvent, paymentEventTriggersEnabled } from '@/lib/events/payment-events-flag';
import { isSourceWebhookEvent, isTicketWebhookEvent, normalizeEvents, webhookCrmEventsEnabled, webhookSourceEnabled } from '@/lib/webhooks/events';
import { buildSampleEnvelope } from '@/lib/webhooks/samples';

export const GET = withApiLog('/api/v1/webhooks/samples/:event', async function GET(request: Request, { params }: { params: Promise<{ event: string }> }) {
  try {
    const ctx = await requireApiKey(request, 'webhooks:manage');
    const events = normalizeEvents([(await params).event], { crmEvents: webhookCrmEventsEnabled() });
    if (!events || (isTicketWebhookEvent(events[0]) && !customerTicketsEnabled())
      || (isSourceWebhookEvent(events[0]) && !webhookSourceEnabled())
      || (isPaymentSwitchEvent(events[0]) && !paymentEventTriggersEnabled())) return fail('not_found', 'Unknown webhook event', 404);
    return ok(buildSampleEnvelope(events[0], ctx.accountId));
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
