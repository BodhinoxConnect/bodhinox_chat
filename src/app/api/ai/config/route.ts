import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { requireCustomFeature } from '@/lib/auth/custom-roles'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { encrypt, decrypt } from '@/lib/whatsapp/encryption'
import { validateAiCredentials } from '@/lib/ai/validate'
import { platformEmbeddingRuntime } from '@/lib/ai/embedding-runtime'
import { managedAiSummary } from '@/lib/ai/runtime'
import { AiError, type AiProvider } from '@/lib/ai/types'
import { geminiApiKey } from '@/lib/ai/gemini-key'
import { normalizeOpenAiCompatibleBaseUrl } from '@/lib/ai/providers/openai-compatible'
import { getT } from '@/lib/i18n/translate'
import { aiDeploymentEnabled } from '@/lib/ai/gate'
import { logAiEvent } from '@/lib/ai/log'
import { clearWorkspaceKeyFailures, readWorkspaceKeyAlert } from '@/lib/ai/workspace-key-alert'
import { withTenant } from '@/lib/db/tenant'
import type { AccountRole } from '@/lib/auth/roles'
import { messengerAutomationEnabled } from '@/lib/messenger/config'
import { webchatAiEnabled } from '@/lib/webchat/config'

/** Recorded on a first Bodhinox AI save, for reference only: the platform chat settings decide what runs. */
const MANAGED_DEFAULT_MODEL = 'claude-haiku-5-5'

const t = getT('Api')

function bad(message: string) {
  return NextResponse.json({ error: message }, { status: 400 })
}

/** v1.1-c: whether the workspace has a number also used in the WhatsApp Business phone app (false on error). */
async function hasPhoneAppNumber(accountId: string, userId: string, role: AccountRole): Promise<boolean> {
  try {
    const rows = await withTenant({ accountId, userId, role }, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM whatsapp_config
      WHERE account_id=${accountId}::uuid AND coexistence_onboarded_at IS NOT NULL LIMIT 1`)
    return rows.length > 0
  } catch {
    return false
  }
}

/** v1.3-c: the current alert about the workspace's own key, for its admins (null on error). */
async function ownKeyAlert(accountId: string, userId: string, role: AccountRole) {
  if (role !== 'owner' && role !== 'admin') return null
  try {
    return await withTenant({ accountId, userId, role }, (tx) => readWorkspaceKeyAlert(tx, accountId))
  } catch {
    return null
  }
}

/**
 * GET /api/ai/config
 *
 * Any member may read the config so the inbox/settings can reflect
 * whether AI is set up. The encrypted key is NEVER returned — only a
 * `has_key` flag; the settings form shows a masked placeholder.
 * `semantic_search`: knowledge search can use embeddings (the platform's
 * embedding settings, or a workspace key stored before they existed).
 * `key_mode`: 'own' or 'managed' (Bodhinox AI); null before the first save.
 * `managed`: whether Bodhinox AI can answer here, the platform chat
 * provider's name (the sub-processor shown in Setup) and the plan's AI
 * credits. Never a platform key, model price or cost.
 * `phone_app_pause_minutes` (v1.1-c): how long a reply from the WhatsApp
 * Business phone app pauses automated replies in that chat; `phone_app_numbers`:
 * whether the workspace has such a number (the settings show the field only then).
 * `key_alert` (v1.3-c): { code, since } while the workspace's own key keeps
 * failing, for owners and admins; null otherwise. A reason code, never provider text.
 */
export async function GET() {
  try {
    const { db, accountId, userId, role } = await getCurrentAccount()

    const { data, error } = await db
      .from('ai_configs')
      // `api_key` is selected only to derive `has_key` — it is stripped
      // out below and never returned to the client.
      .select(
        'provider, model, base_url, system_prompt, is_active, auto_reply_enabled, instagram_auto_reply_enabled, auto_reply_max_per_conversation, handoff_agent_id, api_key, embeddings_api_key, key_mode, phone_app_pause_minutes'
        // v1.5-i: the website chat AI switch, read only (set from AI > Channels), only while WEBCHAT_AI_ENABLED is on.
        + (webchatAiEnabled() ? ', webchat_auto_reply_enabled' : '')
        // v2.3-g: the same for Messenger, while MESSENGER_AUTOMATION_ENABLED is on.
        + (messengerAutomationEnabled() ? ', messenger_auto_reply_enabled' : ''),
      )
      .eq('account_id', accountId)
      .maybeSingle()

    if (error) {
      logAiEvent({ feature: 'config', reason: 'load_failed', accountId })
      return NextResponse.json(
        { error: t('ai.loadConfigFailed') },
        { status: 500 },
      )
    }

    const platformEmbeddings = !!(await platformEmbeddingRuntime().catch(() => null))
    const s = await managedAiSummary(accountId)
    const managed = { available: s.available, provider: s.provider, plan_credits: s.planCredits, includes_ai: s.includesAi }
    const phone_app_numbers = await hasPhoneAppNumber(accountId, userId, role)
    if (!data) return NextResponse.json({ configured: false, key_mode: null, managed, semantic_search: platformEmbeddings, phone_app_numbers })
    // The keys are selected only to derive the flags; neither is returned
    // to the client.
    const { api_key, embeddings_api_key, ...safe } = data
    return NextResponse.json({
      configured: true,
      managed,
      has_key: safe.provider === 'gemini' ? !!geminiApiKey() : !!api_key,
      semantic_search: platformEmbeddings || (aiDeploymentEnabled() && !!embeddings_api_key),
      phone_app_numbers,
      key_alert: safe.key_mode !== 'managed' && safe.provider !== 'gemini' ? await ownKeyAlert(accountId, userId, role) : null,
      ...safe,
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * POST /api/ai/config  (admin+)
 *
 * Upsert the account's AI config. Validates the key with the provider
 * before persisting (mirrors the WhatsApp config verifying with Meta
 * first), then stores the key AES-256-GCM-encrypted. When `api_key` is
 * omitted the existing stored key is reused (the form sends it only
 * when the user re-enters it).
 *
 * `key_mode` 'managed' (Bodhinox AI) needs no provider, model or key: the
 * platform chat settings answer (src/lib/ai/runtime.ts) and a stored own
 * key is kept for switching back. 'own' is the flow above. Absent: the
 * saved mode, or for a first save 'own' when a key is sent and 'managed'
 * otherwise (so a new workspace that turns AI on without a key gets
 * Bodhinox AI).
 *
 * `phone_app_pause_minutes` (v1.1-c, optional): absent leaves it unchanged;
 * otherwise a finite number, stored clamped to 15..1440 whole minutes.
 */
export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin')
    await requireCustomFeature(ctx, 'ai.settings')
    const { db, accountId, userId } = ctx

    const limit = await checkRateLimit(`ai-config:${userId}`, RATE_LIMITS.adminAction)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') return bad(t('common.invalidRequestBody'))
    if ('key_mode' in body && body.key_mode !== 'own' && body.key_mode !== 'managed') return bad(t('common.invalidRequestBody'))

    // Reuse the stored key when the form didn't send a fresh one.
    const { data: existing } = await db
      .from('ai_configs')
      .select('id, provider, model, base_url, api_key, key_mode')
      .eq('account_id', accountId)
      .maybeSingle()
    const sentKey = typeof body.api_key === 'string' && body.api_key.trim() !== ''
    const keyMode: 'own' | 'managed' = body.key_mode === 'own' || body.key_mode === 'managed'
      ? body.key_mode
      : existing ? (existing.key_mode === 'managed' ? 'managed' : 'own')
        : sentKey || body.provider === 'gemini' ? 'own' : 'managed'

    const systemPrompt =
      typeof body.system_prompt === 'string' && body.system_prompt.trim()
        ? body.system_prompt.trim()
        : null
    const isActive = body.is_active === true
    const autoReplyEnabled = body.auto_reply_enabled === true
    // The Instagram auto-reply switch (Stage 2): absent leaves it unchanged, so
    // older clients never switch it; otherwise it must be a boolean.
    const instagramAutoReplyProvided = 'instagram_auto_reply_enabled' in body
    if (instagramAutoReplyProvided && typeof body.instagram_auto_reply_enabled !== 'boolean') return bad(t('common.invalidRequestBody'))

    const phoneAppPauseProvided = 'phone_app_pause_minutes' in body
    const phoneAppPause = Number(body.phone_app_pause_minutes)
    if (phoneAppPauseProvided && (typeof body.phone_app_pause_minutes !== 'number' || !Number.isFinite(phoneAppPause))) {
      return bad(t('common.invalidRequestBody'))
    }

    let maxPer = Number(body.auto_reply_max_per_conversation)
    if (!Number.isFinite(maxPer)) maxPer = 3
    maxPer = Math.min(20, Math.max(1, Math.floor(maxPer)))

    // Handoff routing target for auto-reply. A non-empty string must be a
    // member of this account (else the conversation would be assigned to a
    // stranger); an empty string / null means "leave unassigned" (the
    // shared queue). Absent → left unchanged on update below.
    const rawHandoff =
      typeof body.handoff_agent_id === 'string' ? body.handoff_agent_id.trim() : ''
    const handoffProvided = 'handoff_agent_id' in body
    let handoffAgentId: string | null = null
    if (rawHandoff) {
      const { data: member } = await db
        .from('profiles')
        .select('user_id')
        .eq('account_id', accountId)
        .eq('user_id', rawHandoff)
        .maybeSingle()
      if (!member) return bad(t('ai.handoffNotMember'))
      handoffAgentId = rawHandoff
    }

    const behaviour: Record<string, unknown> = {
      system_prompt: systemPrompt,
      is_active: isActive,
      auto_reply_enabled: autoReplyEnabled,
      auto_reply_max_per_conversation: maxPer,
    }
    // Only touch the handoff target when the form actually sent the field,
    // so a partial save (e.g. flipping a toggle) doesn't wipe it.
    if (handoffProvided) behaviour.handoff_agent_id = handoffAgentId
    if (instagramAutoReplyProvided) behaviour.instagram_auto_reply_enabled = body.instagram_auto_reply_enabled
    if (phoneAppPauseProvided) behaviour.phone_app_pause_minutes = Math.min(1440, Math.max(15, Math.floor(phoneAppPause)))

    // Bodhinox AI: nothing to verify or store about a provider. The stored own
    // provider, model and key (if any) stay as they are for switching back; a
    // first save records the managed default model for reference only (the
    // platform chat settings decide what runs).
    if (keyMode === 'managed') {
      const saved = existing
        ? await db.from('ai_configs').update({ ...behaviour, key_mode: 'managed' }).eq('account_id', accountId)
        : await db.from('ai_configs').insert({
          account_id: accountId, created_by: userId, provider: 'anthropic', model: MANAGED_DEFAULT_MODEL, api_key: null,
          ...behaviour, key_mode: 'managed',
        })
      if (saved.error) {
        logAiEvent({ feature: 'config', reason: existing ? 'update_failed' : 'insert_failed', accountId })
        return NextResponse.json({ error: t('ai.saveConfigFailed') }, { status: 500 })
      }
      await clearWorkspaceKeyFailures(accountId)
      return NextResponse.json({ success: true })
    }

    const provider = body.provider as AiProvider
    if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'openai_compatible' && provider !== 'gemini') {
      return bad(t('ai.providerInvalid'))
    }
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (!model) return bad(t('ai.modelRequired'))

    const baseUrlProvided = 'base_url' in body
    const requestedBaseUrl = typeof body.base_url === 'string' ? body.base_url.trim() : ''

    const rawKey = typeof body.api_key === 'string' ? body.api_key.trim() : ''
    if (provider === 'gemini' && rawKey) return bad(t('ai.geminiNoKey'))

    // Knowledge embeddings use the platform's key (managed AI PR 4): a
    // workspace embeddings key is no longer accepted here. A key stored
    // before stays (and is used only while the platform has none); an
    // `embeddings_api_key` in the body is ignored.

    let apiKeyPlain: string
    let baseUrl: string | null = null
    if (provider === 'openai_compatible') {
      const candidate = baseUrlProvided
        ? requestedBaseUrl
        : existing?.provider === 'openai_compatible'
          ? (existing.base_url ?? '').trim()
          : ''
      if (!candidate) return bad(t('ai.baseUrlRequired'))
      try {
        normalizeOpenAiCompatibleBaseUrl(candidate)
      } catch (err) {
        return bad(err instanceof AiError ? err.message : t('ai.baseUrlInvalid'))
      }
      baseUrl = candidate
      if (!rawKey && existing?.provider === 'openai_compatible' &&
        normalizeOpenAiCompatibleBaseUrl(candidate) !== normalizeOpenAiCompatibleBaseUrl(existing.base_url ?? '')) {
        return NextResponse.json({ error: 'Re-enter the API key when changing the provider endpoint.', code: 'reenter_key' }, { status: 400 })
      }
    }
    if (provider === 'gemini') {
      apiKeyPlain = geminiApiKey()
      if (!apiKeyPlain) return bad(t('ai.geminiUnavailable'))
    } else if (rawKey) {
      apiKeyPlain = rawKey
    } else if (existing?.provider === provider && existing.api_key) {
      try {
        apiKeyPlain = decrypt(existing.api_key)
      } catch {
        return bad(t('ai.storedKeyReenter'))
      }
    } else {
      return bad(t('ai.apiKeyRequired'))
    }

    // Only spend a provider round-trip when the credentials that affect
    // reachability actually changed. A save that just flips a toggle or
    // edits the system prompt on an existing, already-validated config
    // skips the call — no wasted token/latency on the account's key.
    const credentialsChanged =
      !existing ||
      rawKey !== '' ||
      provider !== existing.provider ||
      model !== existing.model ||
      baseUrl !== (existing.base_url ?? null) ||
      provider === 'gemini'

    // Keys are verified with the provider before they are saved. While the
    // deployment kill switch is off nothing can be verified, so nothing that
    // needs verifying is saved (toggling AI off still works).
    if (credentialsChanged && !aiDeploymentEnabled()) {
      return NextResponse.json({ error: t('ai.aiDisabled'), code: 'ai_disabled' }, { status: 503 })
    }

    if (credentialsChanged) {
      try {
        await validateAiCredentials({
          provider,
          model,
          apiKey: apiKeyPlain,
          baseUrl,
          systemPrompt,
          isActive,
          autoReplyEnabled,
          autoReplyMaxPerConversation: maxPer,
          handoffAgentId: null,
          embeddingsApiKey: null,
        })
      } catch (err) {
        if (err instanceof AiError) {
          return NextResponse.json(
            { error: err.message, code: err.code },
            { status: 400 },
          )
        }
        logAiEvent({ feature: 'config', reason: 'validation_failed', accountId, error: err })
        return bad(t('ai.validateWithProviderFailed'))
      }
    }

    const encryptedKey = rawKey ? encrypt(rawKey) : null
    const shared: Record<string, unknown> = { key_mode: 'own', provider, model, base_url: baseUrl, ...behaviour }

    if (existing) {
      const { error: upErr } = await db
        .from('ai_configs')
        .update(provider === 'gemini'
          ? { ...shared, api_key: null }
          : encryptedKey ? { ...shared, api_key: encryptedKey } : shared)
        .eq('account_id', accountId)
      if (upErr) {
        logAiEvent({ feature: 'config', reason: 'update_failed', accountId })
        return NextResponse.json(
          { error: t('ai.saveConfigFailed') },
          { status: 500 },
        )
      }
    } else {
      const { error: insErr } = await db.from('ai_configs').insert({
        account_id: accountId,
        created_by: userId,
        api_key: encryptedKey, // Gemini uses the server environment; other providers require a key.
        ...shared,
      })
      if (insErr) {
        logAiEvent({ feature: 'config', reason: 'insert_failed', accountId })
        return NextResponse.json(
          { error: t('ai.saveConfigFailed') },
          { status: 500 },
        )
      }
    }

    // The new credentials were just verified, so failures of the old ones no longer matter.
    if (credentialsChanged) await clearWorkspaceKeyFailures(accountId)
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * DELETE /api/ai/config  (admin+)
 *
 * Removes the account's AI config (turns everything off and forgets the
 * key). Also used to recover from a corrupted encrypted key.
 */
export async function DELETE() {
  try {
    const ctx = await requireRole('admin')
    await requireCustomFeature(ctx, 'ai.settings')
    const { db, accountId } = ctx
    const { error } = await db
      .from('ai_configs')
      .delete()
      .eq('account_id', accountId)
    if (error) {
      logAiEvent({ feature: 'config', reason: 'delete_failed', accountId })
      return NextResponse.json(
        { error: t('ai.deleteConfigFailed') },
        { status: 500 },
      )
    }
    return NextResponse.json({ success: true })
  } catch (err) {
    return toErrorResponse(err)
  }
}
