// GET  /api/ai/assist/translate (agents and above, 'ai.assist') — whether translation is available
//   to this member now and the team language: 200 { ok, reason, language }. No provider call.
//   With AI_REWRITE_ENABLED on it also has `rewrite`, what Polish offers this member:
//   { ok, reason, dictation, brand_tone, prompts: [{ id, label }] } (one request per composer for both).
// POST /api/ai/assist/translate (agents and above, 'ai.assist', rate limited)
//   { conversationId, direction: 'incoming' } — the customer's latest messages in the team language;
//   { conversationId, direction: 'outgoing', text } — the member's draft (≤ 4000 characters) in the
//   language the customer writes in;
//   { conversationId, direction: 'transcript', messageId } — one voice note's transcript in the team language
//   (v1.5-a, only while VOICE_TRANSCRIPTS_ENABLED is on; otherwise invalid_request).
//   200 { ok: true, text, language, guardFlags } or 200 { ok: false, reason } (AiFallback.<reason>);
//   404 when the conversation is not the caller's; 400 bad input or no customer message.
// Nothing is sent or stored; the member puts the translated draft into the composer and presses Send.
// Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server'
import { toErrorResponse } from '@/lib/auth/account'
import { assistCaller, failureResponse, invalidRequest, NO_STORE, UUID } from '@/lib/ai/assist/http'
import { rewriteAvailability } from '@/lib/ai/assist/rewrite'
import { aiRewriteEnabled } from '@/lib/ai/assist/rewrite-flag'
import { DRAFT_MAX_CHARS, translateAvailability, translateDraft, translateIncoming, translateTranscript } from '@/lib/ai/assist/translate'
import { voiceTranscriptsEnabled } from '@/lib/ai/transcribe/flag'

export async function GET() {
  try {
    const caller = await assistCaller({ rateLimited: false })
    if ('response' in caller) return caller.response
    const { ctx } = caller
    const member = { accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }
    return NextResponse.json({
      ...await translateAvailability(member),
      ...(aiRewriteEnabled() ? { rewrite: await rewriteAvailability(member) } : {}),
    }, { headers: NO_STORE })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const caller = await assistCaller({ rateLimited: true })
    if ('response' in caller) return caller.response
    const { ctx } = caller
    const body = await request.json().catch(() => null)
    const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
    if (!UUID.test(conversationId)) return invalidRequest()
    const member = { accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }
    let result
    if (body?.direction === 'incoming') result = await translateIncoming(member, conversationId)
    else if (body?.direction === 'outgoing' && typeof body.text === 'string' && body.text.trim() && body.text.length <= DRAFT_MAX_CHARS)
      result = await translateDraft(member, conversationId, body.text.trim())
    else if (body?.direction === 'transcript' && voiceTranscriptsEnabled() && typeof body.messageId === 'string' && UUID.test(body.messageId))
      result = await translateTranscript(member, conversationId, body.messageId)
    else return invalidRequest()
    if (!result.ok) return failureResponse(result)
    return NextResponse.json(result, { headers: NO_STORE })
  } catch (error) {
    return toErrorResponse(error)
  }
}
