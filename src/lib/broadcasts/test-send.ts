// ============================================================
// Campaign test send: the chosen template, with the campaign's
// variable mappings, to up to 3 numbers before launch. A number that
// belongs to a contact uses that contact's values; otherwise (and for
// CSV columns) the variable shows as "[name]" so gaps are visible.
// Nothing is recorded against a campaign, and opted-out or blocked
// numbers are refused like any other marketing send. A marketing template
// may take Meta's marketing route (marketing-route.ts), inside one outbound
// intent per number: an unclear answer is listed under Needs review and
// never sent again.
// ============================================================

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuthError } from '@/lib/auth/errors';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { requireFeature } from '@/lib/billing/entitlements';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { getT } from '@/lib/i18n/translate';
import { dispatchOnceOrUncertain, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { decrypt } from '@/lib/whatsapp/encryption';
import { loadSenderConfig } from '@/lib/whatsapp/sender-config';
import { providerMediaUrl } from '@/lib/storage/server';
import { chooseTemplateRoute, MARKETING_ROUTE, sendTemplateRouted, type MarketingRouteCache } from '@/lib/whatsapp/marketing-route';
import { MARKETING_OFF, MARKETING_OFF_MESSAGE, marketingTemplateOff } from '@/lib/contacts/marketing-off';
import { sendTemplateMessage, type SendTemplateMessageArgs } from '@/lib/whatsapp/meta-api';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { assertMessageTemplate } from '@/lib/whatsapp/template-row-guard';
import { buildSendComponents } from '@/lib/whatsapp/template-send-builder';
import { templateKindOf } from '@/lib/whatsapp/template-validators';
import {
  CAMPAIGN_VARIABLE_KEY, campaignVariableKeys, parseCampaignSendExtras, splitFrozenParams, templateSendRefusal,
} from '@/lib/whatsapp/template-send-params';
import { resolveTemplateMediaParams } from '@/lib/whatsapp/template-media';
import { sendSuppression } from '@/lib/contacts/consent';
import { assertMedia, assertOneTimeCodes, variableMapping } from './create-campaign';
import { SAMPLE_ONE_TIME_CODE, withOneTimeCode } from '@/lib/flows/one-time-code-config';
import { campaignNumberId } from './api-campaign';
import { campaignFallbackValuesEnabled } from './personalise-flag';
import { TEST_CLICK_TOKEN, trackedButtonIndex } from './tracking';

const tSend = getT('Validation.templateSend');

export const MAX_TEST_NUMBERS = 3;
const inputSchema = z.object({
  templateId: z.string().uuid(),
  phones: z.array(z.string().trim().min(1).max(64)).min(1).max(MAX_TEST_NUMBERS),
  variables: z.record(z.string().regex(CAMPAIGN_VARIABLE_KEY), variableMapping),
  headerMediaUrl: z.string().trim().min(1).max(2048).optional(),
  /** The campaign's location, offer end and coupon code (template-send-params). */
  sendExtras: z.unknown().optional(),
  /** The number the campaign will send from; omitted means the workspace default. */
  whatsappConfigId: z.string().uuid().nullish(),
}).strict();

/** uncertain: the message may have been sent; `error` says so and is shown as it is, never as "not sent". */
export interface TestSendResult { phone: string; ok: boolean; error?: string; uncertain?: true }
type ContactRow = { id: string; name: string | null; phone: string; email: string | null; company: string | null; opted_out_at: string | null; blocked_at: string | null };

type Target = { phone: string; error: string } | { phone: string; to: string; params: string[] };

function invalid(message: string): never { throw new AuthError(message, 400, 'campaign_input'); }

/** Resolve the body values for one test number (exported for tests). */
export function testParams(
  keys: string[],
  variables: z.infer<typeof inputSchema>['variables'],
  contact: ContactRow | null,
  custom: Map<string, string>,
): string[] {
  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;
    // The campaign's fallback text (v3.1-a), as a person without a value would get it.
    const fallback = campaignFallbackValuesEnabled() ? v.fallback : undefined;
    const own = v.type === 'field' ? contact?.[v.value] : v.type === 'custom_field' ? custom.get(v.value) : undefined;
    return (own?.trim() ? own : fallback || own) || `[${v.type === 'custom_field' ? key : v.value}]`;
  });
}

export async function sendCampaignTest(scope: TenantContext, raw: unknown): Promise<TestSendResult[]> {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) invalid('Choose a template and up to 3 numbers in international format');
  const input = parsed.data;
  const accountId = scope.accountId;

  const prepared = await withTenant(scope, async (tx) => {
    await requireFeature(tx, accountId, 'broadcasts');
    const rows = await tx.$queryRaw<unknown[]>`SELECT * FROM message_templates WHERE account_id=${accountId}::uuid AND id=${input.templateId}::uuid`;
    if (!rows[0]) throw new AuthError('Template unavailable', 404, 'not_found');
    const template = assertMessageTemplate(rows[0], 'campaign test');
    if (template.status !== 'APPROVED') invalid('Choose an approved template');
    const refusal = templateSendRefusal(template, 'campaign');
    if (refusal) invalid(refusal);
    if (await marketingTemplateOff(accountId, template.category, tx)) throw new AuthError(MARKETING_OFF_MESSAGE, 409, MARKETING_OFF);
    const keys = campaignVariableKeys(template);
    if (Object.keys(input.variables).length !== keys.length || keys.some((key) => !Object.hasOwn(input.variables, key))) invalid('Map every template variable before sending a test');
    const headerMediaUrl = input.headerMediaUrl ?? (template.header_media_url?.trim() || undefined);
    await assertMedia(tx, accountId, headerMediaUrl);
    // The campaign's number (or the default), checked against the template's WABA like the campaign itself.
    const numberId = await campaignNumberId(tx, scope, input.whatsappConfigId, template as { waba_id?: string | null });
    const fieldIds = keys.flatMap((key) => (input.variables[key].type === 'custom_field' ? [input.variables[key].value] : []));

    const targets: Target[] = [];
    for (const raw of input.phones) {
      const digits = parseInternationalPhone(raw);
      if (!digits) { targets.push({ phone: raw, error: 'Use international format with + and country code' }); continue; }
      const [contact] = await tx.$queryRaw<ContactRow[]>`SELECT id::text, name, phone, email, company, opted_out_at, blocked_at
        FROM contacts WHERE account_id=${accountId}::uuid AND phone_normalized=${digits} LIMIT 1`;
      if (contact && sendSuppression(contact)) { targets.push({ phone: raw, error: 'This number has opted out or is blocked' }); continue; }
      const values = contact && fieldIds.length
        ? await tx.$queryRaw<{ custom_field_id: string; value: string | null }[]>`SELECT custom_field_id::text, value FROM contact_custom_values
            WHERE account_id=${accountId}::uuid AND contact_id=${contact.id}::uuid AND custom_field_id = ANY(${fieldIds}::uuid[])`
        : [];
      const custom = new Map(values.map((row) => [row.custom_field_id, row.value ?? '']));
      targets.push({ phone: raw, to: digits, params: testParams(keys, input.variables, contact ?? null, custom) });
    }
    return { template, headerMediaUrl, targets, numberId };
  });
  const extras = parseCampaignSendExtras(input.sendExtras);
  if (!extras.ok) invalid(extras.error);
  assertOneTimeCodes([{ template: prepared.template, variables: input.variables, extras: extras.value }]);
  // A test never makes a code that works: it shows a sample in its place.
  const { oneTimeCode, ...sentExtras } = extras.value;
  if (oneTimeCode) sentExtras.couponCode = SAMPLE_ONE_TIME_CODE;
  const carousel = templateKindOf(prepared.template) === 'carousel';

  const sendable = prepared.targets.some((t) => 'to' in t);
  // A setup problem is reported on each number rather than as a server error.
  let credentials: { phoneNumberId: string; accessToken: string } | null = null;
  let media: string | undefined;
  let setupError = '';
  if (sendable) {
    try {
      const config = prepared.numberId
        ? await loadSenderConfig(databaseAdmin({ accountId, role: 'owner' }), accountId, prepared.numberId)
        : null;
      if (config?.phone_number_id && config.access_token) {
        credentials = { phoneNumberId: config.phone_number_id, accessToken: decrypt(config.access_token) };
      } else setupError = 'WhatsApp is not connected for this workspace';
    } catch { setupError = 'WhatsApp is not connected for this workspace'; }
    if (credentials && prepared.headerMediaUrl && !carousel) {
      try { media = await providerMediaUrl(accountId, prepared.headerMediaUrl); }
      catch { credentials = null; setupError = 'The header media is unavailable'; }
    }
  }

  // A trackable template's button needs a value: the test link explains itself instead of tracking.
  const tracked = trackedButtonIndex(prepared.template);
  const results: TestSendResult[] = [];
  const routeCache: MarketingRouteCache = {};
  for (const target of prepared.targets) {
    if (!('to' in target) || !credentials) { results.push({ phone: target.phone, ok: false, error: 'error' in target ? target.error : setupError }); continue; }
    try {
      const params = oneTimeCode ? withOneTimeCode(target.params, SAMPLE_ONE_TIME_CODE) : target.params;
      const frozen = splitFrozenParams(prepared.template, params);
      const cards = carousel
        ? (await resolveTemplateMediaParams(accountId, prepared.template, { cards: frozen.cards }))?.cards
        : undefined;
      const hasExtras = Object.keys(sentExtras).length > 0;
      // A deliberate one-off by the agent, like an inbox send: not queued, not retried.
      const args: SendTemplateMessageArgs = {
        phoneNumberId: credentials.phoneNumberId,
        accessToken: credentials.accessToken,
        to: target.to,
        templateName: prepared.template.name,
        language: prepared.template.language || 'en_US',
        template: prepared.template,
        params: frozen.body ?? params,
        ...(media || tracked >= 0 || cards || hasExtras ? { messageParams: {
          ...sentExtras,
          ...(cards ? { cards } : {}),
          ...(media ? { headerMediaUrl: media } : {}),
          ...(tracked >= 0 ? { buttonParams: { [tracked]: TEST_CLICK_TOKEN } } : {}),
        } } : {}),
      };
      const route = await chooseTemplateRoute({
        accountId, phoneNumberId: credentials.phoneNumberId, category: prepared.template.category, recipient: target.to, cache: routeCache,
      });
      if (route.marketing) {
        // Before the intent: a missing value is an input error, not an unclear send.
        buildSendComponents(prepared.template, { ...args.messageParams, body: args.params });
        await dispatchOnceOrUncertain(accountId, `campaign-test:${input.templateId}:${randomUUID()}:${MARKETING_ROUTE}`,
          () => sendTemplateRouted(args, { accountId, category: prepared.template.category, cache: routeCache }));
      } else {
        await sendTemplateMessage(args);
      }
      results.push({ phone: target.phone, ok: true });
    } catch (error) {
      results.push(error instanceof UncertainDispatchError
        ? { phone: target.phone, ok: false, error: tSend('uncertain'), uncertain: true }
        : { phone: target.phone, ok: false, error: error instanceof Error ? error.message : 'Send failed' });
    }
  }
  return results;
}
