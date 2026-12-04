import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadEmbeddingsKey } from '@/lib/ai/config'
import { ingestDocument } from '@/lib/ai/knowledge'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'
import { tenantOf } from '@/lib/audience/http'
import { textBytes } from '@/lib/ai/knowledge-sources'
import { requireKnowledgeRoom } from '@/lib/billing/limits'
import { withTenant } from '@/lib/db/tenant'

const t = getT('Api')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Params = { params: Promise<{ id: string }> }

/**
 * GET /api/ai/knowledge/[id] — full document (any member).
 */
export async function GET(_request: Request, { params }: Params) {
  try {
    const { db, accountId } = await getCurrentAccount()
    const { id } = await params
    const { data, error } = await db
      .from('ai_knowledge_documents')
      .select('id, title, content, updated_at')
      .eq('account_id', accountId)
      .eq('id', id)
      .maybeSingle()
    if (error) {
      console.error('[ai/knowledge/[id] GET] error:', error)
      return NextResponse.json({ error: t('ai.knowledge.loadDocFailed') }, { status: 500 })
    }
    if (!data) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
    return NextResponse.json(data)
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * PATCH /api/ai/knowledge/[id]  (admin+) — update title/content and
 * re-index when the content changed.
 */
export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin')
    const { db, accountId, userId } = ctx
    const limit = await checkRateLimit(`ai-kb:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const { id } = await params
    const body = await request.json().catch(() => null)
    const title = typeof body?.title === 'string' ? body.title.trim() : undefined
    const content = typeof body?.content === 'string' ? body.content.trim() : undefined
    if (title === undefined && content === undefined) {
      return NextResponse.json({ error: t('ai.knowledge.nothingToUpdate') }, { status: 400 })
    }
    if (title !== undefined && !title) {
      return NextResponse.json({ error: t('common.titleEmpty') }, { status: 400 })
    }
    if (content !== undefined && !content) {
      return NextResponse.json({ error: t('ai.knowledge.contentEmpty') }, { status: 400 })
    }

    // Growth of the text counts toward the plan's knowledge base size (402 plan_limit), checked in the
    // updating transaction; a source's byte_size follows its document (a file keeps its upload size).
    const updated = UUID.test(id) && await withTenant(tenantOf(ctx), async (tx) => {
      const [doc] = await tx.$queryRaw<{ bytes: number; source_id: string | null }[]>`
        SELECT octet_length(content)::int AS bytes, source_id::text FROM ai_knowledge_documents
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`
      if (!doc) return false
      if (content !== undefined) {
        const growth = textBytes(content) - doc.bytes
        await requireKnowledgeRoom(tx, accountId, growth)
        if (doc.source_id) await tx.$executeRaw`UPDATE ai_knowledge_sources SET byte_size=GREATEST(0, byte_size + ${growth}::bigint)
          WHERE account_id=${accountId}::uuid AND id=${doc.source_id}::uuid AND kind <> 'file'`
      }
      await tx.$executeRaw`UPDATE ai_knowledge_documents SET title=COALESCE(${title ?? null}, title), content=COALESCE(${content ?? null}, content)
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid`
      return true
    })
    if (!updated) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })

    if (content !== undefined) {
      const { key: embeddingsApiKey, corrupt } = await loadEmbeddingsKey(
        db,
        accountId,
      )
      try {
        await ingestDocument(db, accountId, { embeddingsApiKey }, id, content)
      } catch (err) {
        const message = err instanceof AiError ? err.message : t('ai.knowledge.indexingFailed')
        console.error('[ai/knowledge/[id] PATCH] ingest error:', err)
        return NextResponse.json(
          {
            success: true,
            warning: t('ai.knowledge.updatedIndexFailed', { message }),
          },
          { status: 200 },
        )
      }
      if (corrupt) {
        return NextResponse.json({
          success: true,
          warning:
            t('ai.knowledge.updatedKeywordOnly'),
        })
      }
    }

    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * DELETE /api/ai/knowledge/[id]  (admin+) — chunks cascade.
 */
export async function DELETE(_request: Request, { params }: Params) {
  try {
    const { db, accountId } = await requireRole('admin')
    const { id } = await params
    const { data, error } = await db
      .from('ai_knowledge_documents')
      .delete()
      .eq('account_id', accountId)
      .eq('id', id)
      .select('id')
    if (error) {
      console.error('[ai/knowledge/[id] DELETE] error:', error)
      return NextResponse.json({ error: t('ai.knowledge.deleteDocFailed') }, { status: 500 })
    }
    if (!data?.length) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
