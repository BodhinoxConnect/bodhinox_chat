// GET  /api/public/webchat/<key>/messages?after=<message id>  the visitor's own chat (v1.2-w2):
//   { messages: [{ id, from: 'visitor'|'team', text, at }] }, ascending. Without `after` the newest 50;
//   with `after`, up to 50 rows from 5 seconds before that message up to it plus up to 50 after it, so
//   the page always advances: the client de-duplicates by id and sends the newest id it holds.
//   v1.2-w3: image and document rows too, each with file: { url, name, mime } (a signed link valid 15
//   to 30 minutes) and text = caption or file name; team rows still 'sent' in the page become
//   'delivered' (the only write).
// POST /api/public/webchat/<key>/messages  { text, client_message_id, website? }: stores the
//   message and queues its follow-up work in one transaction before answering 201 { id, at,
//   duplicate:false }; a repeated client_message_id answers 200 with the stored row (duplicate:true).
// Bearer visitor token required. Anonymous: Origin is checked on POST. Off: 404 first thing.
import { assertOrigin } from '@/lib/auth/csrf';
import { ingestWebchatMessage, listVisitorMessages, normalizeVisitorText, WebchatPublicError } from '@/lib/webchat/ingest';
import { limitMessageIp, limitMessageVisitor, limitPoll } from '@/lib/webchat/limits';
import { widgetGate } from '@/lib/webchat/public-config';
import { bearerToken, visitorTokenHash } from '@/lib/webchat/visitor-token';
import { guard, json, notFound, publicError, readBody, tooMany } from '../../_lib/public';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ key: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request, { params }: Params) {
  const { key } = await params;
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    const token = bearerToken(request);
    if (!token) return json({ code: 'unauthorized' }, 401);
    const tokenHash = visitorTokenHash(token);
    const limited = limitPoll(request, gate.widgetId, tokenHash);
    if (limited) return tooMany(limited);
    const after = new URL(request.url).searchParams.get('after');
    if (after !== null && !UUID.test(after)) return json({ code: 'invalid' }, 400);
    const messages = await listVisitorMessages({ accountId: gate.accountId, widgetId: gate.widgetId, tokenHash, after, key });
    return json({ messages });
  } catch (error) {
    return publicError(error, 'poll');
  }
}

export async function POST(request: Request, { params }: Params) {
  const { key } = await params;
  const refused = guard(request, key);
  if (refused) return refused;
  try {
    assertOrigin(request);
    const body = await readBody(request);
    if (body === 'too_large') return json({ code: 'too_large' }, 413);
    if (!body) return json({ code: 'invalid' }, 400);
    const text = normalizeVisitorText(body.text);
    const clientMessageId = typeof body.client_message_id === 'string' && UUID.test(body.client_message_id)
      ? body.client_message_id.toLowerCase() : null;
    if (!text || !clientMessageId) throw new WebchatPublicError('invalid');
    if (typeof body.website === 'string' && body.website)
      return json({ id: clientMessageId, at: new Date().toISOString(), duplicate: false });
    const gate = await widgetGate(key);
    if (!gate) return notFound();
    const token = bearerToken(request);
    if (!token) return json({ code: 'unauthorized' }, 401);
    // Per IP first and alone; per visitor and per widget only once the token matched a visitor.
    const limited = await limitMessageIp(request, gate.widgetId);
    if (limited) return tooMany(limited);
    const tokenHash = visitorTokenHash(token);
    const stored = await ingestWebchatMessage({ accountId: gate.accountId, widgetId: gate.widgetId, tokenHash, clientMessageId, text,
      limit: () => limitMessageVisitor(gate.widgetId, tokenHash) });
    return json({ id: stored.messageId, at: stored.at.toISOString(), duplicate: stored.duplicate }, stored.duplicate ? 200 : 201);
  } catch (error) {
    return publicError(error, 'message');
  }
}
