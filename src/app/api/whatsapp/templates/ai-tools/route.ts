import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { assertMutation, requireSession } from '@/lib/auth/session'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { chatTokenEstimate, requestMeter } from '@/lib/ai/budget'
import { loadAiConfig } from '@/lib/ai/config'
import { JSON_GENERATION_MAX_OUTPUT_TOKENS } from '@/lib/ai/flow-generator'
import { generateReply } from '@/lib/ai/generate'
import { AiError } from '@/lib/ai/types'
import { promptCharsOf } from '@/lib/ai/usage'
import { getT } from '@/lib/i18n/translate'
import {
  parseTemplateCategoryRequest,
  parseTemplateRewriteRequest,
  type TemplateDraftGenerator,
} from '@/lib/whatsapp/template-ai'
import { rewriteTemplateText, suggestTemplateCategory } from '@/lib/whatsapp/template-ai-tools'
import { templateAiToolsEnabled } from '@/lib/whatsapp/template-ai-tools-flag'

const t = getT('Api')
const NO_STORE = { 'Cache-Control': 'private, no-store' }
const MAX_BODY_BYTES = 16 * 1024

/** The JSON body; null when it is over 16 KB or not JSON. */
async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES) return null
  const text = await request.text().catch(() => '')
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** `code` is a key under `Api.templates.aiTools`. */
const refuse = (code: string, status: number) =>
  NextResponse.json({ error: t(`templates.aiTools.${code}`), code }, { status, headers: NO_STORE })

/**
 * GET /api/whatsapp/templates/ai-tools  (admin+)
 * Returns { enabled }: whether the editor shows the AI help. No database read.
 */
export async function GET() {
  try {
    await requireRole('admin')
    return NextResponse.json({ enabled: templateAiToolsEnabled() }, { headers: NO_STORE })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * POST /api/whatsapp/templates/ai-tools  (admin+, same as submit; 404 while
 * TEMPLATE_AI_TOOLS_ENABLED is off)
 *
 * { tool: 'rewrite', action, text, language, kind } -> { text }
 * { tool: 'category', body_text, header_text?, footer_text?, buttons?, locale } -> { category, reason }
 *
 * Text for the editor only: nothing is saved, submitted to Meta or sent, and
 * no template text is logged. One model call per request, charged once as a
 * writer action, also when the answer is refused (422), because the provider
 * was paid. A 400 is refused before the call and costs nothing.
 */
export async function POST(request: Request) {
  try {
    const { db, accountId, userId } = await requireRole('admin')
    if (!templateAiToolsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    await assertMutation(request, await requireSession(request))

    const userLimit = await checkRateLimit(`ai-template-tools:${userId}`, RATE_LIMITS.aiDraft)
    if (!userLimit.success) return rateLimitResponse(userLimit)
    const accountLimit = await checkRateLimit(`ai-template-tools-acct:${accountId}`, RATE_LIMITS.aiDraftAccount)
    if (!accountLimit.success) return rateLimitResponse(accountLimit)

    const body = await readBody(request)
    const tool = (body as { tool?: unknown } | null)?.tool
    const rewrite = tool === 'rewrite' ? parseTemplateRewriteRequest(body) : null
    const category = tool === 'category' ? parseTemplateCategoryRequest(body) : null
    if (rewrite && !rewrite.ok) return refuse(rewrite.error, 400)
    if (category && !category.ok) return refuse(category.error, 400)
    if (!rewrite && !category) return refuse('toolInvalid', 400)

    const config = await loadAiConfig(db, accountId).catch((err) => {
      console.error('[templates/ai-tools] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), { code: 'key_decrypt_failed', status: 400 })
    })
    if (!config) {
      return NextResponse.json(
        { error: t('templates.aiDraft.notConfigured'), code: 'ai_not_configured' },
        { status: 409 },
      )
    }

    // Called once per request: held before the provider call, settled once after it.
    const generate: TemplateDraftGenerator = async (systemPrompt, messages) => {
      const meter = requestMeter(accountId, chatTokenEstimate(systemPrompt, messages, JSON_GENERATION_MAX_OUTPUT_TOKENS), {
        memberId: userId, conversationId: null, mode: 'draft', provider: config.provider, model: config.model, keySource: config.keySource,
      })
      let failure: unknown
      try {
        await meter.hooks.beforeAttempt()
        const { text, usage } = await generateReply({ config, systemPrompt, messages, maxOutputTokens: JSON_GENERATION_MAX_OUTPUT_TOKENS })
        meter.hooks.afterAttempt(usage, { promptChars: promptCharsOf(systemPrompt, messages), outputChars: text.length })
        return { text, usage }
      } catch (error) {
        failure = error
        throw error
      } finally {
        await meter.finish(failure)
      }
    }

    if (rewrite) {
      const result = await rewriteTemplateText(rewrite.value, generate)
      if (!result.ok) return refuse(result.reason, result.reason === 'invalid_text' ? 400 : 422)
      return NextResponse.json({ text: result.text }, { headers: NO_STORE })
    }
    const result = await suggestTemplateCategory(category!.value, generate)
    if (!result.ok) return refuse(result.reason, 422)
    return NextResponse.json({ category: result.category, reason: result.reason }, { headers: NO_STORE })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
    }
    return toErrorResponse(err)
  }
}
