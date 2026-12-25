// POST /api/integrations/sms/webhook/<connectionId>?m=<message id>&s=<signature> (v2.3-a): public delivery reports of SMS.
// The address is signed by us per SMS (src/lib/sms/reports.ts) and checked first, without the database. Answered only after the report is
// queued; 503 lets the provider try again. 404 while SMS_ENABLED is off.
import { UUID_RE } from '@/lib/contacts/profile';
import { checkRateLimit, clientIpOf, rateLimitResponse } from '@/lib/rate-limit';
import { smsEnabled } from '@/lib/sms/config';
import { queueSmsReport, readReportFields, smsReportSigned } from '@/lib/sms/reports';

export const runtime = 'nodejs';
const MAX_BYTES = 32 * 1024;
/** Per address only what is not signed counts (the provider reports for every workspace from few addresses); per connection only what is. */
const PER_ADDRESS = { limit: 6000, windowMs: 60_000 };
const PER_CONNECTION = { limit: 1200, windowMs: 60_000 };

export async function POST(request: Request, { params }: { params: Promise<{ connectionId: string }> }) {
  const { connectionId } = await params;
  if (!smsEnabled() || !UUID_RE.test(connectionId)) return Response.json({ error: 'Not found' }, { status: 404 });
  try {
    const query = new URL(request.url).searchParams;
    const messageId = query.get('m');
    if (!messageId || !smsReportSigned(connectionId, messageId, query.get('s'))) {
      const byAddress = await checkRateLimit(`smsReport:ip:${clientIpOf(request)}`, PER_ADDRESS);
      return byAddress.success ? Response.json({ error: 'Invalid signature' }, { status: 401 }) : rateLimitResponse(byAddress);
    }
    const byConnection = await checkRateLimit(`smsReport:${connectionId.toLowerCase()}`, PER_CONNECTION);
    if (!byConnection.success) return rateLimitResponse(byConnection);
    if (Number(request.headers.get('content-length')) > MAX_BYTES) return new Response('Payload too large', { status: 413 });
    const reader = request.body?.getReader();
    if (!reader) return new Response('Missing body', { status: 400 });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        return new Response('Payload too large', { status: 413 });
      }
      chunks.push(item.value);
    }
    await queueSmsReport(connectionId, messageId, await readReportFields(Buffer.concat(chunks), request.headers.get('content-type')));
    return Response.json({ received: true });
  } catch (error) {
    console.error('[sms] report not stored', error instanceof Error ? error.name : 'unknown');
    return Response.json({ error: 'Temporarily unavailable' }, { status: 503 });
  }
}
