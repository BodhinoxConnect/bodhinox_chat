// ============================================================
// Campaign drafts that keep every field (batch 7). Saving from any wizard
// step writes the draft's broadcasts row (status 'draft', what the list
// shows) and its full state in broadcast_drafts: CSV rows, header media,
// tracked link, extras, schedule, send-from number, skip-recent and quiet
// hours. Server-side only: CSV rows never sit in the browser's storage and
// never reach realtime events (broadcast_drafts has no outbox trigger).
// Nothing sends from a draft; creating the campaign validates everything again.
// Runs on the app role, so RLS decides who may write (agent and above).
// ============================================================

import { z } from 'zod';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import { abTestSchema, audienceBaseSchema, costCapSchema, failedTagSchema, repliesSchema, sendTimeSchema, sendWindowSchema, variableMapping, CAMPAIGN_LIMITS } from './create-campaign';
import { checkDraftFallback, draftFallback, parseCampaignFallback } from './campaign-fallback';
import { sendFallbackEnabled } from '@/lib/fallback/flag';
import { campaignFailureTagEnabled } from './failure-tag-flag';
import { campaignAbTestEnabled } from './ab-test-flag';
import { campaignListToolsEnabled } from './list-tools-flag';
import { audienceLimitsOf, hasAudienceLimits } from './audience-limits-flag';
import { campaignCostCapEnabled } from './cost-cap-flag';
import { campaignFallbackValuesEnabled, campaignMediaPerPersonEnabled } from './personalise-flag';
import { campaignReplyRoutingEnabled } from './reply-routing-flag';
import { campaignLocalTimeEnabled } from './local-time-flag';
import { numberChoiceSchema } from './number-choice';
import { campaignMultiNumberEnabled } from './several-numbers-flag';
import { UTM_MAX } from './tracking';

const draftUtmTag = z.string().max(UTM_MAX).optional();

const draftAudience = audienceBaseSchema.extend({
  /** The CSV file's name, shown again when the draft reopens. */
  csvFileName: z.string().trim().max(255).optional(),
});

export const draftSchema = z.object({
  name: z.string().trim().min(1).max(200),
  channel: z.enum(['whatsapp', 'instagram']),
  text: z.string().max(1000).optional(),
  templateId: z.string().uuid().nullish(),
  variables: z.record(z.string().max(16), variableMapping).refine((v) => Object.keys(v).length <= CAMPAIGN_LIMITS.variables, 'Too many variables').optional(),
  headerMediaUrl: z.string().trim().max(2048).optional(),
  trackedUrl: z.string().trim().max(2048).optional(),
  /** Link tags as typed; checked when the campaign is created. */
  utm: z.object({ source: draftUtmTag, medium: draftUtmTag, campaign: draftUtmTag }).strict().optional(),
  /** Location, offer end, coupon and card values; checked when the campaign is created. */
  sendExtras: z.record(z.string().max(64), z.unknown()).optional(),
  /** The wizard's schedule (ISO); checked when the campaign is created. */
  scheduledAt: z.string().max(64).optional(),
  whatsappConfigId: z.string().uuid().nullish(),
  sendWindow: sendWindowSchema.nullish(),
  /** A time where each person is; checked when the campaign is created. */
  sendTime: sendTimeSchema.nullish(),
  /** Several numbers; checked when the campaign is created. */
  numbers: numberChoiceSchema.nullish(),
  /** The tag for contacts whose message fails; checked when the campaign is created. */
  failedTag: failedTagSchema.nullish(),
  /** The cost cap; checked when the campaign is created. */
  costCap: costCapSchema.nullish(),
  /** Who gets the replies; checked when the campaign is created. */
  replies: repliesSchema.nullish(),
  quietUntilReply: z.boolean().optional(),
  /** Version B of an A/B test, as far as it is filled in; checked when the campaign is created. */
  abTest: abTestSchema.extend({
    templateId: z.string().uuid().nullable(),
    variables: z.record(z.string().max(16), variableMapping).refine((v) => Object.keys(v).length <= CAMPAIGN_LIMITS.variables, 'Too many variables'),
    headerMediaUrl: z.string().trim().max(2048).optional(),
    sendExtras: z.record(z.string().max(64), z.unknown()).optional(),
  }).nullish(),
  audience: draftAudience,
  /** People with a missing value: skipped or sent empty; checked when the campaign is created. */
  missingValues: z.enum(['skip', 'send_empty']).optional(),
  /** The CSV column with each person's own header file; checked when the campaign is created. */
  headerMediaColumn: z.string().trim().max(64).optional(),
  /** The backup SMS, as far as it is filled in (./campaign-fallback); checked in full when the campaign is created. */
  fallback: z.unknown().optional(),
}).strict();
export type CampaignDraft = z.infer<typeof draftSchema>;

/** Fallback texts leave with their switch, so a draft can still become a campaign. */
function keptMappings(variables: NonNullable<CampaignDraft['variables']>): NonNullable<CampaignDraft['variables']> {
  if (campaignFallbackValuesEnabled()) return variables;
  return Object.fromEntries(Object.entries(variables).map(([key, mapping]) => {
    if (mapping.type === 'static') return [key, mapping];
    const { fallback: _fallback, ...rest } = mapping;
    void _fallback;
    return [key, rest as typeof mapping];
  }));
}

/** The draft row's fields shown in lists; CSV rows travel separately. */
function stateOf(draft: CampaignDraft) {
  const { csvContacts: _rows, ...audience } = draft.audience;
  void _rows;
  return {
    templateId: draft.templateId ?? null,
    headerMediaUrl: draft.headerMediaUrl ?? '',
    trackedUrl: draft.trackedUrl ?? '',
    ...(draft.utm && campaignListToolsEnabled() ? { utm: draft.utm } : {}),
    sendExtras: draft.sendExtras ?? {},
    // Backlog 72: a web image from before the opt-in and country choice reads a draft it does not know as "All contacts". It cannot read the
    // time in this shape and refuses the draft instead.
    scheduledAt: hasAudienceLimits(audience) ? { at: draft.scheduledAt ?? '' } : draft.scheduledAt ?? '',
    whatsappConfigId: draft.whatsappConfigId ?? null,
    sendWindow: draft.sendWindow ?? null,
    ...(draft.sendTime && campaignLocalTimeEnabled() ? { sendTime: draft.sendTime } : {}),
    ...(draft.numbers && campaignMultiNumberEnabled() ? { numbers: draft.numbers } : {}),
    ...(draft.failedTag && campaignFailureTagEnabled() ? { failedTag: draft.failedTag } : {}),
    ...(draft.costCap && campaignCostCapEnabled() ? { costCap: draft.costCap } : {}),
    ...(draft.replies && campaignReplyRoutingEnabled() ? { replies: draft.replies } : {}),
    ...(draft.quietUntilReply && campaignReplyRoutingEnabled() ? { quietUntilReply: true } : {}),
    ...(draft.abTest && campaignAbTestEnabled() ? { abTest: { ...draft.abTest, variables: keptMappings(draft.abTest.variables) } } : {}),
    ...(draft.missingValues && campaignFallbackValuesEnabled() ? { missingValues: draft.missingValues } : {}),
    ...(draft.headerMediaColumn && campaignMediaPerPersonEnabled() ? { headerMediaColumn: draft.headerMediaColumn } : {}),
    audience,
  };
}

function invalid(message: string): never {
  throw new AuthError(message, 400, 'campaign_input');
}

/**
 * Create a draft (no id) or replace one (its id). Returns the draft's id.
 * Only a row still in 'draft' can be replaced; another workspace's id is 404.
 */
export async function saveCampaignDraft(scope: TenantContext, raw: unknown, draftId?: string): Promise<{ id: string }> {
  if (!scope.userId || !scope.role || !hasMinRole(scope.role, 'agent')) throw new ForbiddenError('Saving a campaign draft requires an agent role');
  const parsed = draftSchema.safeParse(raw);
  if (!parsed.success) invalid(parsed.error.issues[0]?.message ?? 'Invalid campaign draft');
  const draft = parsed.data;
  if (draft.channel === 'instagram' && draft.audience.type === 'csv') invalid('Instagram campaigns cannot use a CSV audience');
  // It leaves with its switch, like the other optional parts, so the draft can still become a campaign.
  const fallback = draft.channel === 'whatsapp' && sendFallbackEnabled() ? parseCampaignFallback(draft.fallback) : null;
  if (JSON.stringify(stateOf(draft)).length > 60_000) invalid('This draft is too large to save');
  return withTenant(scope, async (tx) => {
    let template = { name: '', language: 'en_US' };
    if (draft.channel === 'whatsapp' && draft.templateId) {
      const rows = await tx.$queryRaw<{ name: string; language: string | null }[]>`
        SELECT name, language FROM message_templates WHERE account_id=${scope.accountId}::uuid AND id=${draft.templateId}::uuid`;
      if (!rows[0]) invalid('Template unavailable');
      template = { name: rows[0].name, language: rows[0].language || 'en_US' };
    }
    if (fallback) await checkDraftFallback(tx, scope.accountId, fallback);
    const { csvContacts: _csv, csvFileName: _file, ...audienceFilter } = draft.audience;
    void _csv; void _file;
    const variables = draft.channel === 'instagram' ? {} : keptMappings(draft.variables ?? {});
    const text = draft.channel === 'instagram' ? (draft.text ?? '').slice(0, 1000) : null;
    let id: string;
    if (draftId) {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        UPDATE broadcasts SET name=${draft.name}, template_name=${template.name}, template_language=${template.language},
          template_variables=${JSON.stringify(variables)}::jsonb, audience_filter=${JSON.stringify(audienceFilter)}::jsonb,
          channel=${draft.channel}, message_text=${text}, updated_at=now()
        WHERE account_id=${scope.accountId}::uuid AND id=${draftId}::uuid AND status='draft' RETURNING id::text`;
      if (!rows[0]) throw new AuthError('Draft unavailable', 404, 'not_found');
      id = rows[0].id;
    } else {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,template_variables,audience_filter,status,channel,message_text)
        VALUES(${scope.accountId}::uuid,${scope.userId}::uuid,${draft.name},${template.name},${template.language},
          ${JSON.stringify(variables)}::jsonb,${JSON.stringify(audienceFilter)}::jsonb,'draft',${draft.channel},${text})
        RETURNING id::text`;
      id = rows[0].id;
    }
    const csvRows = draft.audience.type === 'csv' && draft.audience.csvContacts?.length ? JSON.stringify(draft.audience.csvContacts) : null;
    const state = { ...stateOf(draft), audience: { ...stateOf(draft).audience, ...(draft.audience.csvFileName ? { csvFileName: draft.audience.csvFileName } : {}) }, ...(fallback ? { fallback } : {}) };
    await tx.$executeRaw`
      INSERT INTO broadcast_drafts(account_id,broadcast_id,state,csv_rows,updated_by)
      VALUES(${scope.accountId}::uuid,${id}::uuid,${JSON.stringify(state)}::jsonb,${csvRows}::jsonb,${scope.userId}::uuid)
      ON CONFLICT (account_id,broadcast_id) DO UPDATE SET state=EXCLUDED.state, csv_rows=EXCLUDED.csv_rows, updated_by=EXCLUDED.updated_by`;
    return { id };
  });
}

/** Everything a saved draft holds, for the wizard to reopen it; null when it is not a draft of this workspace. */
export async function loadCampaignDraft(scope: TenantContext, draftId: string): Promise<CampaignDraft | null> {
  return withTenant(scope, async (tx) => {
    const rows = await tx.$queryRaw<{
      name: string; channel: string; message_text: string | null; template_variables: unknown; audience_filter: unknown;
      state: Record<string, unknown> | null; csv_rows: unknown; named_template_id: string | null;
    }[]>`
      SELECT b.name, b.channel, b.message_text, b.template_variables, b.audience_filter, d.state, d.csv_rows,
        -- A draft saved before broadcast_drafts existed names its template only; find the approved one.
        (SELECT t.id::text FROM message_templates t WHERE t.account_id=b.account_id AND b.template_name<>''
          AND t.name=b.template_name AND COALESCE(t.language,'en_US')=COALESCE(b.template_language,'en_US') AND t.status='APPROVED'
          ORDER BY t.created_at DESC LIMIT 1) AS named_template_id
      FROM broadcasts b LEFT JOIN broadcast_drafts d ON d.account_id=b.account_id AND d.broadcast_id=b.id
      WHERE b.account_id=${scope.accountId}::uuid AND b.id=${draftId}::uuid AND b.status='draft'`;
    const row = rows[0];
    if (!row) return null;
    const state = row.state ?? {};
    const audience = { ...((state.audience as object | undefined) ?? (row.audience_filter as object | null) ?? { type: 'all' }) } as Record<string, unknown>;
    if (audience.type === 'csv' && Array.isArray(row.csv_rows)) audience.csvContacts = row.csv_rows;
    const draft = {
      name: row.name,
      channel: row.channel === 'instagram' ? 'instagram' : 'whatsapp',
      ...(row.channel === 'instagram' ? { text: row.message_text ?? '' } : {}),
      templateId: (state.templateId as string | null | undefined) ?? (row.channel === 'instagram' ? null : row.named_template_id),
      variables: Object.fromEntries(Object.entries((row.template_variables as Record<string, unknown> | null) ?? {}).filter(([key]) => key !== CAMPAIGN_SEND_EXTRAS_KEY)),
      headerMediaUrl: (state.headerMediaUrl as string | undefined) ?? '',
      trackedUrl: (state.trackedUrl as string | undefined) ?? '',
      ...(state.utm && campaignListToolsEnabled() ? { utm: state.utm as CampaignDraft['utm'] } : {}),
      sendExtras: (state.sendExtras as Record<string, unknown> | undefined) ?? {},
      scheduledAt: (state.scheduledAt && typeof state.scheduledAt === 'object' ? (state.scheduledAt as { at?: string }).at : (state.scheduledAt as string | undefined)) ?? '',
      whatsappConfigId: (state.whatsappConfigId as string | null | undefined) ?? null,
      sendWindow: (state.sendWindow as { start: number; end: number } | null | undefined) ?? null,
      ...(state.sendTime && campaignLocalTimeEnabled() ? { sendTime: state.sendTime as CampaignDraft['sendTime'] } : {}),
      ...(state.numbers && campaignMultiNumberEnabled() ? { numbers: state.numbers as CampaignDraft['numbers'] } : {}),
      ...(state.failedTag && campaignFailureTagEnabled() ? { failedTag: state.failedTag as { tagId: string; onlyNotOnWhatsapp?: boolean } } : {}),
      ...(state.costCap && campaignCostCapEnabled() ? { costCap: state.costCap as CampaignDraft['costCap'] } : {}),
      ...(state.replies && campaignReplyRoutingEnabled() ? { replies: state.replies as CampaignDraft['replies'] } : {}),
      ...(state.quietUntilReply && campaignReplyRoutingEnabled() ? { quietUntilReply: true } : {}),
      ...(state.abTest && campaignAbTestEnabled() ? { abTest: state.abTest as CampaignDraft['abTest'] } : {}),
      ...(state.missingValues && campaignFallbackValuesEnabled() ? { missingValues: state.missingValues as CampaignDraft['missingValues'] } : {}),
      ...(state.headerMediaColumn && campaignMediaPerPersonEnabled() ? { headerMediaColumn: state.headerMediaColumn as string } : {}),
      ...(state.fallback && sendFallbackEnabled() && draftFallback(state.fallback) ? { fallback: draftFallback(state.fallback) } : {}),
      audience,
    };
    // Rows saved before this module (or edited since) are read leniently: unknown fields are dropped, not fatal.
    const parsed = draftSchema.safeParse(draft);
    if (parsed.success) return parsed.data;
    const loose = {
      ...draft, variables: {}, sendExtras: {}, audience: { type: 'all', ...audienceLimitsOf(audience) },
      // The test stays on (dropping it would send version A to everyone) and version B keeps its template and hold-out;
      // its values are filled again, like version A's.
      ...(draft.abTest ? { abTest: {
        templateId: z.string().uuid().safeParse(draft.abTest.templateId).data ?? null,
        variables: {},
        holdout: abTestSchema.shape.holdout.safeParse(draft.abTest.holdout).data,
      } } : {}),
    };
    const fallback = draftSchema.safeParse(loose);
    return fallback.success ? fallback.data : null;
  });
}

/**
 * Remove a draft (its broadcast_drafts row goes with it, ON DELETE CASCADE). Used once the
 * wizard created the campaign it was finishing. Only a row still in 'draft' is removed;
 * false when there is none in this workspace.
 */
export async function deleteCampaignDraft(scope: TenantContext, draftId: string): Promise<boolean> {
  if (!scope.userId || !scope.role || !hasMinRole(scope.role, 'agent')) throw new ForbiddenError('Removing a campaign draft requires an agent role');
  return withTenant(scope, async (tx) => {
    const removed = await tx.$executeRaw`
      DELETE FROM broadcasts WHERE account_id=${scope.accountId}::uuid AND id=${draftId}::uuid AND status='draft'`;
    return removed > 0;
  });
}
