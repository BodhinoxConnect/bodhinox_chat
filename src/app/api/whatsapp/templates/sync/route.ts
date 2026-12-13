import { NextResponse } from 'next/server'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { tenantOf } from '@/lib/audience/http'
import { getT } from '@/lib/i18n/translate'
import { listTemplateWabaNumbers } from '@/lib/whatsapp/template-number'
import { loadSenderConfig, numberErrorText, type SenderConfigRow } from '@/lib/whatsapp/sender-config'
import { NoNumberError } from '@/lib/whatsapp/numbers'
import { syncTemplatesFromMeta, TemplateSyncMetaError } from '@/lib/whatsapp/template-sync'

const t = getT('Api')

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
}

/**
 * Sync message templates from Meta → local message_templates table
 * (lib/whatsapp/template-sync, shared with the daily whatsapp.template_sync job).
 */

const META_API_VERSION = 'v21.0'
const META_API_BASE = `https://graph.facebook.com/${META_API_VERSION}`

/**
 * The optional `{ whatsapp_config_id }` body: sync only that number's WABA.
 * No body (or no id) syncs every WABA, as before. Undefined = an unreadable body or id.
 */
async function requestedNumberId(request: Request): Promise<string | null | undefined> {
  const text = await request.text().catch(() => '')
  if (!text.trim()) return null
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  const id = (body as { whatsapp_config_id?: unknown }).whatsapp_config_id
  if (id === undefined || id === null) return null
  // Anything but a non-empty string is refused (never read as "the default number").
  return typeof id === 'string' && id ? id : undefined
}

export async function POST(request: Request) {
  try {
    // Syncing rewrites the account-wide template catalog, which is
    // settings-class data: `canEditSettings` and the message_templates
    // insert/update RLS policies (migration 017) both require 'admin'.
    // Resolving account_id off the profile only proved membership.
    const ctx = await requireRole('admin')
    const { db, accountId, userId } = ctx

    const numberId = await requestedNumberId(request)
    if (numberId === undefined) {
      return NextResponse.json({ error: t('templates.invalidJsonBody') }, { status: 400 })
    }
    // A chosen number must be this workspace's (account_id is matched with
    // the id); another workspace's id reads as not found, before any Meta call.
    let onlyWaba: string | null = null
    if (numberId !== null) {
      try {
        const config = await loadSenderConfig(db, accountId, numberId)
        if (!config.waba_id) return NextResponse.json({ error: t('common.wabaIdMissing') }, { status: 400 })
        onlyWaba = config.waba_id
      } catch (e) {
        if (!(e instanceof NoNumberError)) throw e
        return NextResponse.json(
          { error: numberErrorText(e), ...(e.reason === 'disconnected' ? { code: 'whatsapp_number_disconnected' } : {}) },
          { status: e.reason === 'disconnected' ? 409 : 400 },
        )
      }
    }

    // A workspace can connect numbers in several WABAs; each WABA's
    // templates are fetched with one of its numbers' tokens.
    let wabaNumbers: SenderConfigRow[]
    try {
      wabaNumbers = await listTemplateWabaNumbers(db, accountId)
      if (onlyWaba) wabaNumbers = wabaNumbers.filter((config) => config.waba_id === onlyWaba)
    } catch {
      return NextResponse.json(
        {
          error:
            t('common.whatsappNotConfiguredConnect'),
        },
        { status: 400 },
      )
    }

    if (wabaNumbers.length === 0) {
      return NextResponse.json(
        {
          error:
            t('common.wabaIdMissing'),
        },
        { status: 400 },
      )
    }

    const result = await syncTemplatesFromMeta({
      db, accountId, userId, wabaNumbers, apiBase: META_API_BASE, events: { context: tenantOf(ctx) },
    })

    return NextResponse.json({
      success: result.errors.length === 0,
      ...result,
    })
  } catch (error) {
    // Meta refused a page: nothing was written.
    if (error instanceof TemplateSyncMetaError) {
      return NextResponse.json(
        { error: error.metaMessage ?? t('templates.metaApiStatus', { status: error.httpStatus }) },
        { status: 502 },
      )
    }
    // Meta did not answer in time: nothing was written, so the user can simply retry.
    if (isTimeout(error)) {
      return NextResponse.json({ error: t('templates.metaTimeout') }, { status: 504 })
    }
    // Auth failures map to 401/403 rather than being folded into the
    // generic 500 below, which surfaces `error.message` as a sync failure.
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error)
    }
    console.error('Error syncing WhatsApp templates:', error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.syncFailed'),
      },
      { status: 500 },
    )
  }
}
