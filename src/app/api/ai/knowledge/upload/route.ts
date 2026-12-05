// POST /api/ai/knowledge/upload multipart { file, title? } — add a PDF, DOCX, TXT or Markdown file to the
//   knowledge base (admin, rate limited). The text is extracted here, within size and page caps, and stored as
//   a 'file' source; chunking and embedding are queued for the worker.
//   201 { source, truncated }; 400 no file; 402 plan_limit (file larger than the plan allows, too many sources,
//   or knowledge base full); 413 over the 50 MB ceiling or 300 pages; 415 unsupported type; 422 unreadable or empty.
//   The plan's file size (knowledge_file_bytes) bounds how much of the body is read at all.
// The file itself is not kept, only its extracted text.

import { NextResponse } from 'next/server'
import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body'
import { requireRole } from '@/lib/auth/account'
import { tenantOf } from '@/lib/audience/http'
import { extractFileText, FileExtractError } from '@/lib/ai/file-extract'
import { createFileSource, KnowledgeSourceError, SOURCE_TITLE_MAX } from '@/lib/ai/knowledge-sources'
import { knowledgeSourceErrorResponse } from '@/lib/ai/knowledge-sources-http'
import { knowledgeFileLimit } from '@/lib/billing/limits'
import { withTenant } from '@/lib/db/tenant'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

export const runtime = 'nodejs'

/** Room for the multipart envelope around the largest allowed file. */
const ENVELOPE_BYTES = 64 * 1024

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin')
    const limit = await checkRateLimit(`ai-sources:upload:${ctx.userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)
    // Over the plan's size: 402 with the plan's upgrade message; over the ceiling every plan shares: 413.
    const fileLimit = await withTenant(tenantOf(ctx), (tx) => knowledgeFileLimit(tx, ctx.accountId))
    const tooLarge = () => fileLimit.refusal ?? new FileExtractError('too_large')
    const bytes = await readBoundedBody(request, fileLimit.maxBytes + ENVELOPE_BYTES).catch((error: unknown) => {
      throw error instanceof BodyTooLargeError ? tooLarge() : error
    })
    const form = await new Response(bytes, { headers: { 'Content-Type': request.headers.get('Content-Type') || '' } })
      .formData()
      .catch(() => null)
    const file = form?.get('file')
    if (!(file instanceof File)) throw new KnowledgeSourceError('invalid_input')
    if (file.size > fileLimit.maxBytes) throw tooLarge()
    const rawTitle = form?.get('title')
    const title = (typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle : file.name || 'Document')
      .replace(/\s+/g, ' ').trim().slice(0, SOURCE_TITLE_MAX)
    const extracted = await extractFileText(new Uint8Array(await file.arrayBuffer()), { name: file.name, contentType: file.type })
    // The uploaded file's size is what counts toward the plan's knowledge base size (402 plan_limit when full).
    const source = await createFileSource(tenantOf(ctx), { title, text: extracted.text, bytes: file.size })
    return NextResponse.json({ source, truncated: extracted.truncated }, { status: 201, headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return knowledgeSourceErrorResponse(error)
  }
}
