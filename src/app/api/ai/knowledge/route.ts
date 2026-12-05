import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadEmbeddingRuntime } from '@/lib/ai/embedding-runtime'
import { ingestDocument } from '@/lib/ai/knowledge'
import { AiError } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'
import { tenantOf } from '@/lib/audience/http'
import { textBytes } from '@/lib/ai/knowledge-sources'
import { requireKnowledgeRoom } from '@/lib/billing/limits'
import { requireFeature } from '@/lib/billing/entitlements'
import { withTenant } from '@/lib/db/tenant'

const t = getT('Api')

/**
 * GET /api/ai/knowledge
 *
 * List the account's knowledge-base documents (any member).
 */
export async function GET() {
  try {
    const { db, accountId } = await getCurrentAccount()
    const { data, error } = await db
      .from('ai_knowledge_documents')
      .select('id, title, updated_at')
      .eq('account_id', accountId)
      .order('updated_at', { ascending: false })
    if (error) {
      console.error('[ai/knowledge GET] error:', error)
      return NextResponse.json(
        { error: t('ai.knowledge.loadKbFailed') },
        { status: 500 },
      )
    }
    return NextResponse.json({ documents: data ?? [] })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * POST /api/ai/knowledge  (admin+)
 *
 * Create a document, then chunk + (optionally) embed it. If indexing
 * fails the document is still saved so the admin can retry via reindex.
 * Its text counts toward the plan's knowledge base size: 402 plan_limit
 * when it would not fit (checked in the inserting transaction).
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin')
    const { db, accountId, userId } = ctx
    const limit = await checkRateLimit(`ai-kb:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const title = typeof body?.title === 'string' ? body.title.trim() : ''
    const content = typeof body?.content === 'string' ? body.content.trim() : ''
    if (!title || !content) {
      return NextResponse.json(
        { error: t('ai.knowledge.titleContentRequired') },
        { status: 400 },
      )
    }

    const doc = await withTenant(tenantOf(ctx), async (tx) => {
      await requireFeature(tx, accountId, 'ai_assistant')
      await requireKnowledgeRoom(tx, accountId, textBytes(content))
      return (await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO ai_knowledge_documents(account_id, created_by, title, content)
        VALUES (${accountId}::uuid, ${userId}::uuid, ${title}, ${content}) RETURNING id::text`)[0]
    })

    const { runtime: embedding, corrupt } = await loadEmbeddingRuntime(db, accountId)
    try {
      await ingestDocument(
        db,
        accountId,
        { embedding },
        doc.id,
        content,
      )
    } catch (err) {
      const message = err instanceof AiError && embedding?.keySource === 'workspace' ? err.message : t('ai.knowledge.indexingFailed')
      console.error('[ai/knowledge POST] ingest error:', err)
      return NextResponse.json(
        {
          success: true,
          id: doc.id,
          warning: t('ai.knowledge.savedIndexFailed', { message }),
        },
        { status: 200 },
      )
    }

    if (corrupt) {
      return NextResponse.json({
        success: true,
        id: doc.id,
        warning:
          t('ai.knowledge.savedKeywordOnly'),
      })
    }
    return NextResponse.json({ success: true, id: doc.id })
  } catch (err) {
    return toErrorResponse(err)
  }
}
