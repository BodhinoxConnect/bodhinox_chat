import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { requirePermission } from '@/lib/auth/permissions'
import { enqueueJob } from '@/lib/jobs/queue'
import { BroadcastError, broadcastNumberError } from '@/lib/whatsapp/broadcast-core'
import { loadSenderConfig } from '@/lib/whatsapp/sender-config'
import { flagLegacyUncertain, RESUME_MAX_PER_REQUEST, scopeStatuses } from '@/lib/whatsapp/broadcast-resume'
import { randomUUID } from 'node:crypto'
import { campaignHeaderMedia, unpauseBroadcast } from '@/lib/broadcasts/pause'
import { campaignMarketingOff } from '@/lib/broadcasts/workspace-pause'
import { costCapStillReached } from '@/lib/broadcasts/cost-cap'
import { goOnNow, requireRoomInNewMonth } from '@/lib/broadcasts/daily-limit'
import { campaignDailyLimitEnabled } from '@/lib/broadcasts/daily-limit-flag'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { campaignCostCapEnabled, type CostCapHit } from '@/lib/broadcasts/cost-cap-flag'
import { releaseAwaitingCampaignNow } from '@/lib/broadcasts/awaiting-template'
import { templateApprovalAutosendEnabled } from '@/lib/broadcasts/template-autosend-flag'
import { smsCampaignsEnabled } from '@/lib/sms/config'
import { lostVersionUnavailable, versionTemplateUnavailable } from '@/lib/broadcasts/ab-variants'
import { campaignProductsProblem } from '@/lib/broadcasts/campaign-products'
import { assertStoredCampaignNumbers, limitedCampaignNumbers } from '@/lib/broadcasts/number-access'
import { notOnFilter, numbersInUse, numbersToRetry } from '@/lib/broadcasts/several-numbers'
import { withTenant, type TenantContext } from '@/lib/db/tenant'
import { campaignWaitsForQuietHours } from '@/lib/send-guard/campaign'
import { requirePlanFeature } from '@/lib/billing/feature-gate'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import { RETRYABLE_RECIPIENT_FILTER, templateUnavailable } from '@/lib/whatsapp/send-refusal-codes'

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db, accountId, userId, role } = await requireRole('agent')
    await requirePermission({ accountId, userId, role }, 'campaigns.send')
    await requirePlanFeature({ accountId, userId, role }, 'broadcasts')
    const { id } = await params
    const body = await request.json().catch(() => ({}))
    const scope = body.scope === 'failed' || body.scope === 'all' ? body.scope : 'pending'
    const { data, error } = await db.from('broadcasts').select('id,status,scheduled_at,whatsapp_config_id,channel,template_name,template_language,pause_reason,waiting_until,waiting_reason,send_time_mode').eq('id', id).eq('account_id', accountId).single()
    if (error || !data) return NextResponse.json({ error: 'Broadcast unavailable' }, { status: 404 })
    // A scheduled campaign whose time has passed but has not started was held
    // (its number was disconnected) and may be resumed; one still due later may not.
    const due = data.status === 'scheduled' && !!data.scheduled_at && new Date(data.scheduled_at as string).getTime() <= Date.now()
    // A draft was never sent: it must go through create/schedule, not resume.
    if ((data.status === 'scheduled' && !due) || data.status === 'cancelled' || data.status === 'draft')
      return NextResponse.json({ error: 'Draft, scheduled or cancelled campaigns cannot be resumed' }, { status: 409 })
    // Retrying failed rows of a paused campaign would unpause it with only a retry pass queued, leaving its
    // pending rows stalled: resume it (scope 'pending') first, then retry its failed recipients.
    if (data.status === 'paused' && scope !== 'pending')
      return NextResponse.json({ error: 'Resume this paused campaign first, then retry its failed recipients', code: 'resume_paused_first' }, { status: 409 })
    // Paused by a cost cap that still has no room: say so instead of resuming into an immediate pause.
    if (data.status === 'paused' && data.pause_reason === 'cost_cap' && campaignCostCapEnabled()) {
      const hit = await costCapStillReached({ accountId, userId, role }, id)
      if (hit) return NextResponse.json({ error: COST_CAP_REACHED[hit], code: 'cost_cap', hit }, { status: 409 })
    }
    // The end of an offer is fixed at creation: resuming would only pause again.
    if (data.status === 'paused' && data.pause_reason === 'offer_ended')
      return refused('offer_ended', 'The limited offer of this campaign has ended. Duplicate the campaign with a new offer end, or cancel the rest.')
    // Still no room in the plan this month (an SMS is not a message of the plan): 402 with the reason instead of an immediate pause.
    if (data.status === 'paused' && data.pause_reason === 'plan_limit' && data.channel !== 'sms' && (campaignDailyLimitEnabled() || data.send_time_mode))
      await withTenant({ accountId, userId, role }, (tx) => requireRoomInNewMonth(tx, accountId, id), getWorkerPrisma())
    const sms = data.channel === 'sms'
    // The pass would pause it again at once (lib/broadcasts/sms).
    if (sms && !smsCampaignsEnabled()) return refused('sms_off', 'SMS campaigns are not available at the moment')
    // Instagram and SMS campaigns have no WhatsApp number or template to check here; their pass checks their own.
    const notWhatsapp = sms || data.channel === 'instagram'
    // Its own number (the default when it has none) must be connected: a held
    // campaign stays held, never moved to another number. Instagram campaigns
    // check their account per recipient when they send.
    // "Retry failed" of a campaign with several numbers leaves out the people of one that cannot send, and says how many.
    const retry = !notWhatsapp && scope === 'failed' ? await withTenant({ accountId, userId, role }, (tx) => numbersToRetry(tx, accountId, id)) : null
    // The member's channel access covers every number this request sends from; people an A/B test holds back follow later.
    if (!notWhatsapp) await withTenant({ accountId, userId, role }, (tx) => assertStoredCampaignNumbers(tx, { accountId, userId, role }, id,
      retry ? { numbers: retry.all } : { statuses: [...scopeStatuses(scope), 'held'] }))
    // The worker keeps to the member's numbers as well: another one may work again until it runs, or people may wait on it.
    const limited = retry ? await withTenant({ accountId, userId, role }, (tx) => limitedCampaignNumbers(tx, { accountId, userId, role })) : null
    if (!notWhatsapp) try {
      // With several numbers: every one the people of this request have (backlog 74).
      const numbers = scope === 'failed' ? retry?.all : (await withTenant({ accountId, userId, role }, (tx) => numbersInUse(tx, accountId, id, scopeStatuses(scope))))?.map((n) => n.id)
      for (const number of numbers ?? [(data.whatsapp_config_id as string | null | undefined) ?? null])
        await loadSenderConfig(db, accountId, number)
    } catch (numberError) {
      const mapped = broadcastNumberError(numberError)
      if (mapped instanceof BroadcastError) return NextResponse.json({ error: mapped.message, code: mapped.code }, { status: mapped.status })
      throw numberError
    }
    // Meta refuses every send of a paused, disabled or rejected template: say so instead of resuming
    // into an immediate pause.
    const templateRefused = () => NextResponse.json({ error: 'This campaign\'s template is paused, disabled or rejected in Meta. Resume once Meta approves it again, or duplicate the campaign with an approved template.', code: 'template_unavailable' }, { status: 409 })
    if (!notWhatsapp && typeof data.template_name === 'string' &&
      (templateUnavailable((await resolveTemplateRow(db, accountId, data.template_name, data.template_language as string | null)).row) ||
        // An A/B campaign needs every version's template.
        await withTenant({ accountId, userId, role }, (tx) => versionTemplateUnavailable(tx, accountId, id))))
      return templateRefused()
    const productsProblem = notWhatsapp ? null : await withTenant({ accountId, userId, role }, (tx) => campaignProductsProblem(tx, accountId, id))
    if (productsProblem === 'products_missing')
      return refused(productsProblem, 'This campaign has no products that fit its template. Duplicate the campaign and choose the products, or use another template.')
    if (productsProblem)
      return refused(productsProblem, 'A product of this campaign is hidden or no longer in the catalogue of its number. Show it again and resume, or duplicate the campaign with other products.')
    // S10b: with marketing messages off the pass would only pause again.
    const off = notWhatsapp ? null : await withTenant({ accountId, userId, role }, (tx) => campaignMarketingOff(tx, accountId, id))
    if (off) return refused(off.code, off.message)
    const headerMediaUrl = !notWhatsapp && typeof body.headerMediaUrl === 'string' ? body.headerMediaUrl.trim() : undefined
    if (headerMediaUrl && headerMediaUrl.length > 2048) return NextResponse.json({ error: 'Invalid media URL' }, { status: 400 })
    // The recipients this request covers, for the confirmation. Uncertain sends are
    // left out: they wait for reconciliation on the campaign page.
    if (scope !== 'pending') await flagLegacyUncertain(db, id)
    // Failed recipients of the version that lost a hold-out test are left out while its template cannot be sent.
    const lostVersion = scope === 'pending' || notWhatsapp ? null
      : await withTenant({ accountId, userId, role }, (tx) => lostVersionUnavailable(tx, accountId, id))
    const recipients = (columns: string, options?: { count: 'exact'; head: true }) => {
      const query = db.from('broadcast_recipients').select(columns, options)
        .eq('broadcast_id', id).in('status', scopeStatuses(scope)).is('outcome_uncertain_at', null)
        // Meta's final refusals (131049, 131026) are never retried.
        .or(RETRYABLE_RECIPIENT_FILTER)
      const kept = lostVersion ? query.neq('variant_id', lostVersion) : query
      const working = notOnFilter(retry?.out ?? [], data.whatsapp_config_id as string | null)
      return working ? kept.or(working) : kept
    }
    const counted = await recipients('id', { count: 'exact', head: true })
    if (counted.error) throw new Error('Broadcast recipient count failed')
    const inScope = counted.count ?? 0
    if (lostVersion && inScope === 0) return templateRefused()
    // A campaign set up on a template in review (v1.3-b) starts only through the release, never the unpause below:
    // it has no job yet, and its template may have been refused or changed. Not behind the switch on purpose.
    if (data.status === 'paused' && (data.pause_reason === 'awaiting_template' || data.pause_reason === 'template_changed'))
      return await resumeAwaiting({ accountId, userId, role }, id, data.pause_reason, inScope)
    // Pending rows continue pass after pass; failed rows beyond one pass need another retry.
    const resuming = scope === 'pending' || sms ? inScope : Math.min(inScope, RESUME_MAX_PER_REQUEST)
    // ie-a (SEND_GUARD_ENABLED): the pass would only hold people, so the page says that nothing goes out yet. The same
    // people as the pass plans: the oldest ones, up to its cap. Only a wording, so a failed check never stops the request.
    const waits = !notWhatsapp && inScope > 0 && typeof data.template_name === 'string' &&
      await campaignWaitsForQuietHours(db, accountId, id, { name: data.template_name, language: data.template_language as string | null },
        () => recipients('id, contact:contacts(phone,wa_user_id,opted_out_at,blocked_at)')
          .order('created_at', { ascending: true }).order('id', { ascending: true }).range(0, RESUME_MAX_PER_REQUEST - 1)).catch(() => false)
    // A retry request id lets the worker give rows Meta failed after accepting them one new send.
    const retryId = scope === 'pending' ? undefined : randomUUID()
    // A campaign that waits for the next day (backlog 79): "Go on now" runs its waiting job, which carries its header file and list of people.
    // One that waits for its people's own times (backlog 92) has nobody to go on with: its pass finds that out and waits again.
    const went = scope === 'pending' && data.waiting_until && data.waiting_reason !== 'local_time' ? await goOnNow({ accountId, userId, role }, id) : false
    if (went === 'full') return refused('daily_limit', 'This number has reached its own daily limit of campaign messages. An admin can raise it on the Campaigns page; the campaign goes on by itself the next day.')
    if (went) return NextResponse.json({ success: true, broadcast_id: id, scope, queued: true, resuming, remaining: 0, unsendable: 0 }, { status: 202 })
    // A paused campaign goes back to sending before its pass is queued (the dispatcher skips paused ones).
    // One that was paused before its time waits for that time again.
    const runAt = data.status === 'paused' && data.scheduled_at && new Date(data.scheduled_at as string).getTime() > Date.now()
      ? new Date(data.scheduled_at as string) : undefined
    if (data.status === 'paused') await unpauseBroadcast({ accountId, userId, role }, id, runAt !== undefined)
    // In the job as well: a worker of the release before reads the header file only there.
    const header = headerMediaUrl || (notWhatsapp ? null : await campaignHeaderMedia({ accountId, userId, role }, id))
    const jobId = await enqueueJob('broadcast.dispatch', { broadcastId: id, scope, ...(retryId ? { retryId } : {}), ...(limited ? { allowedNumbers: limited } : {}), ...(header ? { headerMediaUrl: header } : {}) }, { tenantId: accountId, ...(runAt ? { runAt } : {}), requeueCompleted: true, dedupeKey: retryId ? `broadcast:${id}:retry:${retryId}` : `broadcast:${id}:initial` })
    return NextResponse.json({ success: true, broadcast_id: id, scope, job_id: jobId, queued: true, resuming, remaining: inScope - resuming, unsendable: 0, ...(retry?.skipped ? { number_not_working: retry.skipped } : {}), ...(waits ? { waits_for_quiet_hours: true } : {}) }, { status: 202 })
  } catch (error) { return toErrorResponse(error) }
}

const COST_CAP_REACHED: Record<CostCapHit, string> = {
  campaign: 'This campaign has reached its cost cap (an estimate). Raise or remove the cap first.',
  month: 'This workspace has reached its monthly campaign cost limit (an estimate). An admin can raise it, or resume next month.',
  unpriced: 'A cost cap is set, but some of the remaining people have no message price. An admin can allow sending to them uncounted, or remove the cap.',
}

const refused = (code: string, error: string) => NextResponse.json({ error, code }, { status: 409 })

async function resumeAwaiting(scope: TenantContext, id: string, reason: 'awaiting_template' | 'template_changed', recipients: number) {
  const changed = () => refused('template_changed', 'This campaign\'s template changed during review, or its offer has ended, so it cannot be sent as it was set up. Duplicate the campaign to send it.')
  if (reason === 'template_changed') return changed()
  const { outcome, templateStatus } = await releaseAwaitingCampaignNow(scope, id)
  if (templateStatus === null)
    return refused('template_missing', 'This campaign\'s template no longer exists. Cancel the campaign, or duplicate it with another template.')
  if (templateStatus !== 'APPROVED')
    return refused('template_pending', `Meta has not approved this template yet. ${templateApprovalAutosendEnabled()
      ? 'The campaign sends by itself once it is approved.' : 'Press Resume again once it is approved.'}`)
  if (outcome.refused.length) return changed()
  if (outcome.held.length)
    return refused('campaign_held', 'This campaign cannot start yet: the workspace is on hold, the plan has no campaigns, or its number is not connected.')
  // An approval webhook, a sync or a cancel got there first.
  if (!outcome.released.length) return refused('conflict', 'This campaign has just changed. Reload the page.')
  return NextResponse.json({ success: true, broadcast_id: id, scope: 'pending', queued: true, resuming: recipients, remaining: 0, unsendable: 0 }, { status: 202 })
}
