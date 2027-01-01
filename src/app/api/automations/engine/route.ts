import { withJobScope } from '@/lib/jobs/scope'
import { Prisma } from '@prisma/client'
import { NextResponse } from 'next/server'
import { tenantOf } from '@/lib/audience/http'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { parseAutomationChannel } from '@/lib/automations/validate'
import { withTenant, type TenantContext } from '@/lib/db/tenant'
import { conversationVisibleSql } from '@/lib/inbox/inbox-scope'
import { getT } from '@/lib/i18n/translate'
import type { AutomationTriggerType } from '@/types'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The caller sees the named chat and every chat of the contact, so whichever one a rule uses. Ids it does not know are left to the engine. */
async function callerSees(tenant: TenantContext, contactId: unknown, conversationId: unknown): Promise<boolean> {
  const ids = [contactId || null, conversationId || null]
  if (!ids.every((id) => id === null || (typeof id === 'string' && UUID.test(id)))) return false
  const [row] = await withTenant(tenant, (tx) => tx.$queryRaw<{ ok: boolean }[]>`
    SELECT NOT EXISTS (SELECT 1 FROM conversations c WHERE c.account_id=${tenant.accountId}::uuid
      AND (c.contact_id=${ids[0]}::uuid OR c.id=${ids[1]}::uuid) AND (${Prisma.raw(conversationVisibleSql('c'))}) IS NOT TRUE) AS ok`)
  return row.ok
}

/**
 * Manual trigger for testing or for external integrations that want
 * to fire automations. Auth is required — we resolve the caller's
 * account_id and dispatch over the account's automations.
 *
 * `channel` ('whatsapp' or 'instagram') picks which channel's automations
 * run; absent means WhatsApp, as before channels existed. A context
 * conversation_id must be on that channel (the engine refuses it otherwise).
 * The chat and the contact's chats must be ones the caller can see; like an
 * unknown id, anything else is answered the same and runs nothing.
 */
export async function POST(request: Request) {
  // Firing automations sends outbound messages — a write action. Require
  // at least `agent`; a viewer must not be able to trigger sends.
  let tenant: TenantContext
  try {
    tenant = tenantOf(await requireRole('agent'))
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = await request.json().catch(() => null)
  if (!body?.trigger_type) {
    return NextResponse.json({ error: 'trigger_type required' }, { status: 400 })
  }
  const channel = parseAutomationChannel(body.channel)
  if (!channel) {
    return NextResponse.json({ error: getT('Automations.channelSection')('invalidChannel'), code: 'invalid_channel' }, { status: 400 })
  }

  const { accountId } = tenant
  if (await callerSees(tenant, body.contact_id, body.context?.conversation_id)) await withJobScope({ accountId, role: 'owner' }, () => runAutomationsForTrigger({
    accountId,
    channel,
    triggerType: body.trigger_type as AutomationTriggerType,
    contactId: body.contact_id ?? null,
    context: body.context ?? {},
  }))

  return NextResponse.json({ ok: true })
}
