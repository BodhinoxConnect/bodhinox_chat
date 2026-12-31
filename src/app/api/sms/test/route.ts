// POST /api/sms/test (v2.3-a), admins: { template_id, to, values: { <variable name>: text } } queues one test SMS to a typed Indian mobile
// number and answers 202 { message_id }; its state is at GET /api/sms/messages?id=<message_id>. A value that does not fit answers
// 400 { code, variable }. At most 10 a minute per workspace, besides the connection's daily limit.
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { smsChange, smsJson } from '@/lib/sms/routes';
import { queueTestSms } from '@/lib/sms/send';

export const runtime = 'nodejs';

export const POST = (request: Request) => smsChange(request, async (actor, body) => {
  const limit = await checkRateLimit(`sms-test:${actor.accountId}`, { limit: 10, windowMs: 60_000 });
  return limit.success ? smsJson({ message_id: await queueTestSms(actor, body) }, 202) : rateLimitResponse(limit);
});
