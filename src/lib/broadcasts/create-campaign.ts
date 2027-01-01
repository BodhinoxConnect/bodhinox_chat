import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { memberAreaRole } from '@/lib/auth/custom-roles';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { assertMessageTemplate } from '@/lib/whatsapp/template-row-guard';
import { templateKindOf } from '@/lib/whatsapp/template-validators';
import {
  CAMPAIGN_SEND_EXTRAS_KEY, CAMPAIGN_VARIABLE_KEY, campaignVariableKeys, parseCampaignSendExtras, templateSendNeeds, templateSendRefusal, type CampaignSendExtras,
} from '@/lib/whatsapp/template-send-params';
import { isProductTemplateKind, productsFitKind, productTemplatesEnabled, type SendProducts } from '@/lib/whatsapp/product-templates';
import { resolveCampaignProducts } from './campaign-products';
import { normalizePhone, isValidE164 } from '@/lib/whatsapp/phone-utils';
import { AudienceFilterError, assertFilterReferences, compileAudienceFilter } from '@/lib/audience/filter';
import { listFilter } from '@/lib/audience/lists';
import { loadSegmentFilter } from '@/lib/audience/segments';
import { assertAudienceLimits, inCountriesSql, optedInSql } from './audience-limits';
import { CAMPAIGN_COUNTRIES } from './audience-limits-flag';
import { freezeRecheck, type FrozenRecheck } from './send-recheck';
import { checkoutOpenTx } from '@/lib/commerce/coupons';
import { ONE_TIME_CODE_TOKEN, oneTimeCodesEnabled } from '@/lib/flows/one-time-code-config';
import { productPicksEnabled, usesPickToken } from '@/lib/commerce/product-picks-config';
import { assertCampaignSample } from './campaign-sample';
import { trackedButtonIndex, UTM_MAX, validTrackedUrl } from './tracking';
import { requireFeature, requireWithinLimit } from '@/lib/billing/entitlements';
import { requireSendingAllowed } from '@/lib/billing/suspension';
import { requireCampaignSendRoom } from '@/lib/billing/limits';
import { campaignNumberId } from './api-campaign';
import { assertCampaignNumbers, defaultNumberId } from './number-access';
import { templateApprovalAutosendEnabled } from './template-autosend-flag';
import { campaignFailureTagEnabled } from './failure-tag-flag';
import { campaignAbTestEnabled } from './ab-test-flag';
import { campaignListToolsEnabled } from './list-tools-flag';
import { campaignCostCapEnabled, COST_CAP_LIMITS } from './cost-cap-flag';
import { ownDailyLimit } from './daily-limit';
import { campaignNumbers, numberChoiceSchema, numberForContactSql, numberShares, type NumberShare } from './number-choice';
import { personNumberSql } from './several-numbers';
import { campaignMultiNumberEnabled } from './several-numbers-flag';
import { campaignDailyLimitEnabled, campaignDays, MAX_CAMPAIGN_DAYS } from './daily-limit-flag';
import { nextDayStart, type SendWindow } from './send-window';
import { previewTimes, startOfChosenDay, zoneKeySql } from './local-time';
import { campaignLocalTimeEnabled, quietHoursLeaveTime, SEND_TIME_MODES, sendTimeValid, type SendTime, type SendTimePreview } from './local-time-flag';
import { loadActiveSendGuard } from '@/lib/send-guard/guard';
import { inrPriceExists } from './cost-cap';
import { fallbackMaxSchema, parseCampaignFallback } from './campaign-fallback';
import { checkFallbackInput } from '@/lib/fallback/save';
import { countsAsMarketing, fallbackValueEntries } from '@/lib/fallback/rule';
import { sendFallbackEnabled, smsStepOf } from '@/lib/fallback/flag';
import { campaignFallbackValuesEnabled, campaignMediaPerPersonEnabled, MISSING_VALUE_SKIP_MESSAGE, type MissingValueMode } from './personalise-flag';
import { PERSON_MEDIA_MESSAGES, personMediaLinkProblem } from './person-media';
import { assertReplyTarget } from './reply-routing';
import { campaignReplyRoutingEnabled, REPLY_MODES } from './reply-routing-flag';
import { isMediaHeaderKind } from '@/lib/whatsapp/media-header-types';
import { workspaceTimezone } from '@/lib/analytics/range';
import { MEDIA_LINK_SKIP_CODE, MISSING_VALUE_SKIP_CODE, templateUnavailable } from '@/lib/whatsapp/send-refusal-codes';
import { parseMessagingLimit } from '@/lib/whatsapp/phone-health';

// Recipients and their frozen parameters are built in SQL, so the cap bounds one insert, not request memory.
// parameterCells bounds recipients × variables, so one request cannot freeze an unbounded amount of data.
export const CAMPAIGN_LIMITS={bodyBytes:5*1024*1024,recipients:50_000,csvRows:10_000,csvColumns:20,tags:100,variables:50,parameterCells:500_000,maxScheduleDays:90} as const;
/** "Skip people messaged in the last X days" goes up to a year (matches the column check). */
export const MAX_SKIP_RECENT_DAYS=365;
/** Quiet hours as minutes after local midnight; the time zone is the workspace's, read on the server. */
/** The campaign's cost cap in paise (lib/broadcasts/cost-cap); refused while its switch is off. */
export const costCapSchema=z.object({capMinor:z.number().int().min(COST_CAP_LIMITS.minMinor).max(COST_CAP_LIMITS.maxMinor)}).strict();
/** The tag for contacts whose message fails (lib/broadcasts/failed-tags); ignored while its switch is off. */
export const failedTagSchema=z.object({tagId:z.string().uuid(),onlyNotOnWhatsapp:z.boolean().optional()}).strict();
/** Who gets the chats of people who reply (lib/broadcasts/reply-routing); refused while its switch is off. */
export const repliesSchema=z.object({
  mode:z.enum(REPLY_MODES),
  assignTo:z.union([
    z.object({mode:z.literal('member'),user_id:z.string().uuid()}).strict(),
    z.object({mode:z.literal('team'),team_id:z.string().uuid()}).strict(),
  ]),
}).strict();
export const sendWindowSchema=z.object({start:z.number().int().min(0).max(1439),end:z.number().int().min(0).max(1439)}).strict()
  .refine(w=>w.start!==w.end,'The send window must start and end at different times');
/** A time of day where each person is (lib/broadcasts/local-time); refused while its switch is off. */
export const sendTimeSchema=z.object({mode:z.enum(SEND_TIME_MODES),start:z.number().int().min(0).max(1439),latest:z.number().int().min(0).max(1439)}).strict()
  .refine(sendTimeValid,'The latest time must be at least one hour after the start');
/** Used when a person has no value of their own (CAMPAIGN_FALLBACK_VALUES_ENABLED); refused while it is off. */
const fallback=z.string().trim().min(1).max(1024).optional();
export const variableMapping=z.discriminatedUnion('type',[
  z.object({type:z.literal('static'),value:z.string().max(1024)}).strict(),
  z.object({type:z.literal('field'),value:z.enum(['name','phone','email','company']),fallback}).strict(),
  z.object({type:z.literal('custom_field'),value:z.string().uuid(),fallback}).strict(),
  /** A column of the uploaded CSV (CSV audiences only); each row supplies its own value. */
  z.object({type:z.literal('csv_column'),value:z.string().trim().min(1).max(64),fallback}).strict(),
]);
const mapping=variableMapping;
/** Version B of an A/B test (CAMPAIGN_AB_TEST_ENABLED); version A is the campaign's own template and values. */
export const abTestSchema=z.object({
  templateId:z.string().uuid(),variables:z.record(z.string().regex(CAMPAIGN_VARIABLE_KEY),mapping),
  headerMediaUrl:z.string().trim().min(1).max(2048).optional(),sendExtras:z.unknown().optional(),
  /** Hold back this share; the version with the better rate after the wait goes to them (v1.4-m, lib/broadcasts/ab-winner). */
  holdout:z.object({percent:z.number().int().min(10).max(50),metric:z.enum(['read','click','reply']),waitHours:z.number().int().min(1).max(72)}).strict().optional(),
}).strict();
const csvRow=z.object({
  phone:z.string().min(1).max(64),name:z.string().max(256).optional(),
  values:z.record(z.string().max(64),z.string().max(1024)).refine(v=>Object.keys(v).length<=CAMPAIGN_LIMITS.csvColumns,'Too many CSV columns').optional(),
}).strict();
/** Exported for the cost estimate (lib/analytics/campaign-cost), which counts the same audience. */
export const audienceBaseSchema=z.object({
  type:z.enum(['all','tags','custom_field','csv','segment','list']),
  segmentId:z.string().uuid().optional(),
  listId:z.string().uuid().optional(),
  tagIds:z.array(z.string().uuid()).max(CAMPAIGN_LIMITS.tags).optional(),
  excludeTagIds:z.array(z.string().uuid()).max(CAMPAIGN_LIMITS.tags).optional(),
  customField:z.object({fieldId:z.string().uuid(),operator:z.enum(['is','is_not','contains']),value:z.string().max(1024)}).strict().optional(),
  csvContacts:z.array(csvRow).max(CAMPAIGN_LIMITS.csvRows).optional(),
  /** CSV only: send once per row even when a number repeats (each row keeps its own values). */
  allowDuplicates:z.boolean().optional(),
  /** Leave out contacts sent a campaign or sequence message in the last N days (0 or omitted = off). */
  skipRecentDays:z.number().int().min(0).max(MAX_SKIP_RECENT_DAYS).optional(),
  /** Backlog 72 (CAMPAIGN_AUDIENCE_LIMITS_ENABLED, WhatsApp): only contacts who opted in, and only numbers of these countries. */
  onlyOptedIn:z.boolean().optional(),
  countries:z.array(z.string().refine(v=>CAMPAIGN_COUNTRIES.has(v),'Unknown country')).max(CAMPAIGN_COUNTRIES.size).optional(),
  /** CSV only: the sender confirmed these people agreed to get WhatsApp messages (required to create). */
  consentConfirmed:z.boolean().optional(),
}).strict();
export const audienceSchema=audienceBaseSchema.superRefine((a,ctx)=>{
  if((a.type==='tags'&&!a.tagIds?.length)||(a.type==='custom_field'&&!a.customField)||(a.type==='csv'&&!a.csvContacts?.length)||(a.type==='segment'&&!a.segmentId)||(a.type==='list'&&!a.listId))
    ctx.addIssue({code:'custom',message:'Audience configuration is incomplete'});
});
const utmTag=z.string().trim().min(1).max(UTM_MAX).regex(/^[^\u0000-\u001f\u007f]+$/).optional();
/** Link tags added to the tracked destination at click time (lib/broadcasts/tracking applyUtm). */
export const utmSchema=z.object({source:utmTag,medium:utmTag,campaign:utmTag}).strict();

const inputSchema=z.object({
  name:z.string().trim().min(1).max(200),templateId:z.string().uuid(),audience:audienceSchema,
  /** Body {{n}} as "n"; a carousel card's body {{n}} as "c<card>_n" (lib/whatsapp/template-send-params). */
  variables:z.record(z.string().regex(CAMPAIGN_VARIABLE_KEY),mapping),headerMediaUrl:z.string().trim().min(1).max(2048).optional(),
  /** Send later instead of now (ISO timestamp, 1 minute to 90 days ahead). */
  scheduledAt:z.string().datetime({offset:true}).optional(),
  /** Where a trackable template's link button finally leads (lib/broadcasts/tracking). */
  trackedUrl:z.string().trim().max(2048).optional(),
  /** Link tags for the tracked link (CAMPAIGN_LIST_TOOLS_ENABLED); dropped when the template tracks no link. */
  utm:utmSchema.nullish(),
  /** Location, offer end and coupon code: the same for every recipient. */
  sendExtras:z.unknown().optional(),
  /** The number to send from; the workspace default when omitted. */
  whatsappConfigId:z.string().uuid().nullish(),
  /** Send from several numbers of its WhatsApp account (CAMPAIGN_MULTI_NUMBER_ENABLED, lib/broadcasts/number-choice). */
  numbers:numberChoiceSchema.nullish(),
  /** One id per wizard session: a repeated create with it returns the campaign already created. */
  clientRequestId:z.string().uuid().optional(),
  /** Quiet hours: send only inside this daily window (workspace time zone); omitted = any time. */
  sendWindow:sendWindowSchema.nullish(),
  /** Each person gets it at a time where they are, instead of a send window (CAMPAIGN_LOCAL_TIME_ENABLED). */
  sendTime:sendTimeSchema.nullish(),
  /** Tag contacts whose message fails (CAMPAIGN_FAILURE_TAG_ENABLED). */
  failedTag:failedTagSchema.nullish(),
  /** Pause the campaign before its estimated cost passes this (CAMPAIGN_COST_CAP_ENABLED). */
  costCap:costCapSchema.nullish(),
  /** Who gets the replies, and whether chats stay down in the list until then (CAMPAIGN_REPLY_ROUTING_ENABLED). */
  replies:repliesSchema.nullish(),
  quietUntilReply:z.boolean().optional(),
  /** Accept a template still in review: the campaign waits and sends once Meta approves it (lib/broadcasts/awaiting-template). */
  whenApproved:z.boolean().optional(),
  /** A second message version: half of the people get it instead (lib/broadcasts/ab-test-flag). */
  abTest:abTestSchema.nullish(),
  /** People with a missing value and no fallback text (CAMPAIGN_FALLBACK_VALUES_ENABLED): skipped unless said otherwise. */
  missingValues:z.enum(['skip','send_empty']).optional(),
  /** The CSV column with each person's own header picture or file (CAMPAIGN_MEDIA_PER_PERSON_ENABLED, lib/broadcasts/person-media). */
  headerMediaColumn:z.string().trim().min(1).max(64).optional(),
  /** The backup SMS (SEND_FALLBACK_ENABLED); ./campaign-fallback reads and checks it. */
  fallback:z.unknown().optional(),
}).strict();
export type CampaignInput=z.infer<typeof inputSchema>;
const FIELD_COLUMNS={name:Prisma.sql`c.name`,phone:Prisma.sql`c.phone`,email:Prisma.sql`c.email`,company:Prisma.sql`c.company`};

/** When the campaign should start, or null to start now. Requires an ISO time with an explicit offset. */
export function parseSchedule(value:string|undefined,now=new Date()):Date|null{
  if(!value)return null;
  if(!z.string().datetime({offset:true}).safeParse(value).success)invalid('Choose a valid date and time');
  const at=new Date(value);
  if(at.getTime()<now.getTime()+60_000)invalid('Schedule the campaign at least one minute ahead');
  if(at.getTime()>now.getTime()+CAMPAIGN_LIMITS.maxScheduleDays*86_400_000)invalid(`Campaigns can be scheduled at most ${CAMPAIGN_LIMITS.maxScheduleDays} days ahead`);
  return at;
}
function invalid(message:string):never{throw new AuthError(message,400,'campaign_input');}
const jsonIds=(ids:string[])=>Prisma.sql`SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)`;

export async function assertOwnedIds(tx:TenantTransaction,accountId:string,kind:'tags'|'custom_fields',ids:string[]){
  const unique=[...new Set(ids)];if(!unique.length)return;
  // Identifiers are fixed enum values; only values become SQL parameters.
  const table=kind==='tags'?Prisma.sql`tags`:Prisma.sql`custom_fields`;
  const found=await tx.$queryRaw<{id:string}[]>(Prisma.sql`SELECT id FROM ${table} WHERE account_id=${accountId}::uuid AND id IN (${jsonIds(unique)}) FOR SHARE`);
  if(found.length!==unique.length)invalid(`Some ${kind==='tags'?'audience tags':'custom fields'} are unavailable in this workspace`);
}

export async function assertMedia(tx:TenantTransaction,accountId:string,value:string|undefined){
  if(!value)return;
  const origin=process.env.APP_URL||process.env.NEXT_PUBLIC_SITE_URL||'http://localhost:3000';
  let url:URL;try{url=new URL(value,origin);}catch{invalid('Invalid header media URL');}
  if(url.username||url.password||url.hash)invalid('Invalid header media URL');
  if(url.origin===new URL(origin).origin&&url.pathname==='/api/media/object'){
    const bucket=url.searchParams.get('bucket'),key=url.searchParams.get('key');
    if(!bucket||!key)invalid('Invalid workspace header media');
    const found=await tx.$queryRaw<{id:string}[]>`SELECT id FROM media_objects WHERE account_id=${accountId}::uuid AND bucket=${bucket} AND object_key=${key} FOR SHARE`;
    if(!found.length)invalid('Header media is unavailable in this workspace');
  }else if(url.protocol!=='https:'||value.startsWith('/'))invalid('Header media requires an HTTPS URL or workspace media object');
}

/**
 * The audience as `FROM … WHERE … ORDER BY` over `contacts c`. A CSV audience first upserts its
 * contacts, then joins its rows as `x` (one recipient per row, so a row can carry its own values).
 * Read-only callers must not pass a CSV audience (it writes contacts).
 * `frozen` is what the campaign keeps in audience_filter beside the audience: with a segment of people who had not paid, or had not
 * completed a form, what that was about, so each send checks again whether they have since (send-recheck).
 */
export async function audienceSource(tx:TenantTransaction,scope:TenantContext,input:Pick<CampaignInput,'audience'>,channel:'whatsapp'|'instagram'|'sms'='whatsapp',
  /** Adds each CSV row's own header link as x.media, or why it cannot be used as x.media_err. */
  {mediaColumn}:{mediaColumn?:string}={}):Promise<{from:Prisma.Sql;where:Prisma.Sql;order:Prisma.Sql;frozen:FrozenRecheck}>{
  const {audience}=input;const accountId=scope.accountId;
  const conditions:Prisma.Sql[]=[Prisma.sql`c.account_id=${accountId}::uuid`];
  let from=Prisma.sql`contacts c`,order=Prisma.sql`c.id`;
  let frozen:FrozenRecheck={};
  if(audience.type==='csv'){
    const {byPhone,sendRows}=csvSendRows(audience,mediaColumn);
    // Canonical sorting gives concurrent overlapping imports the same unique-index lock order.
    const rows=[...byPhone.values()].sort((a,b)=>a.phone.localeCompare(b.phone));
    // v1.2-c: uploaded campaign contacts send no contact webhooks.
    await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
    await tx.$executeRaw`INSERT INTO contacts(account_id,user_id,phone,name)
      SELECT ${accountId}::uuid,${scope.userId}::uuid,x.phone,x.name
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(phone text,name text) ORDER BY x.phone
      ON CONFLICT(account_id,phone_normalized) WHERE phone_normalized<>'' DO NOTHING`;
    from=Prisma.sql`jsonb_to_recordset(${JSON.stringify(sendRows)}::jsonb) AS x(ord int,phone text,vals jsonb${mediaColumn?Prisma.sql`,media text,media_err text`:Prisma.empty})
      JOIN contacts c ON c.account_id=${accountId}::uuid AND c.phone_normalized=x.phone`;
    order=Prisma.sql`x.ord`;
  }else if(audience.type==='segment'){
    try{
      const filter=await loadSegmentFilter(tx,accountId,audience.segmentId!,{lock:true});
      // Tags, lists or campaigns the segment names may have been deleted since it was saved.
      await assertFilterReferences(tx,accountId,filter);
      conditions.push(compileAudienceFilter(accountId,filter));
      frozen=freezeRecheck(filter);
    }catch(error){if(error instanceof AudienceFilterError)invalid(error.message);throw error;}
  }else if(audience.type==='list'){
    const filter=listFilter(audience.listId!);
    try{await assertFilterReferences(tx,accountId,filter);}
    catch(error){if(error instanceof AudienceFilterError)invalid(error.message);throw error;}
    // A list archived by a plan downgrade cannot start a new campaign.
    const [archived]=await tx.$queryRaw<{n:number}[]>`SELECT count(*)::int AS n FROM contact_lists WHERE account_id=${accountId}::uuid AND id=${audience.listId!}::uuid AND archived_at IS NOT NULL`;
    if(archived.n)invalid('This list is archived because of your plan. Upgrade or restore it to use it in a campaign');
    conditions.push(compileAudienceFilter(accountId,filter));
  }else if(audience.type==='tags'){
    conditions.push(Prisma.sql`EXISTS(SELECT 1 FROM contact_tags t WHERE t.account_id=${accountId}::uuid AND t.contact_id=c.id AND t.tag_id IN (${jsonIds(audience.tagIds!)}))`);
  }else if(audience.type==='custom_field'){
    const f=audience.customField!;
    const match=f.operator==='is'?Prisma.sql`v.value=${f.value}`:f.operator==='is_not'?Prisma.sql`v.value<>${f.value}`:Prisma.sql`strpos(lower(v.value),lower(${f.value}))>0`;
    conditions.push(Prisma.sql`EXISTS(SELECT 1 FROM contact_custom_values v WHERE v.account_id=${accountId}::uuid AND v.contact_id=c.id AND v.custom_field_id=${f.fieldId}::uuid AND ${match})`);
  }
  conditions.push(...sendableConditions(accountId,audience,channel));
  return {from,where:Prisma.join(conditions,' AND '),order,frozen};
}

/**
 * "Skip people messaged in the last X days": no campaign message sent (Meta accepted it and it did not fail)
 * and no sequence message sent to the contact since the cutoff. Uses broadcast_recipients_contact_sent_idx
 * and sequence_message_sends_contact_sent_idx.
 */
export function recentlyMessagedSql(accountId:string,days:number):Prisma.Sql{
  const since=Prisma.sql`now()-make_interval(days=>${days}::int)`;
  return Prisma.sql`(EXISTS(SELECT 1 FROM broadcast_recipients rr WHERE rr.account_id=${accountId}::uuid AND rr.contact_id=c.id
      AND rr.sent_at IS NOT NULL AND rr.sent_at>=${since} AND rr.status IN ('sent','delivered','read','replied'))
    OR EXISTS(SELECT 1 FROM sequence_message_sends sm WHERE sm.account_id=${accountId}::uuid AND sm.contact_id=c.id
      AND sm.status='sent' AND sm.updated_at>=${since}))`;
}

/**
 * The rules every audience shares over `contacts c`: not archived, consent, a channel address, excluded tags and the frequency cap.
 * For 'sms' without consent and address: lib/broadcasts/sms adds its own (smsRefusalSql), which depend on the template's category.
 */
export function sendableConditions(accountId:string,audience:Pick<CampaignInput['audience'],'excludeTagIds'|'skipRecentDays'|'onlyOptedIn'|'countries'>,channel:'whatsapp'|'instagram'|'sms'='whatsapp'):Prisma.Sql[]{
  assertAudienceLimits(audience,channel);
  // Opted-out and blocked contacts never receive campaigns (lib/contacts/consent).
  const conditions=[Prisma.sql`c.archived_at IS NULL`];
  if(channel!=='sms')conditions.push(Prisma.sql`c.opted_out_at IS NULL AND c.blocked_at IS NULL`);
  if(channel==='instagram'){
    // An Instagram campaign needs an Instagram conversation and the Instagram subscription (lib/broadcasts/instagram).
    conditions.push(Prisma.sql`c.instagram_opted_out_at IS NULL`);
    conditions.push(Prisma.sql`EXISTS(SELECT 1 FROM conversations cv WHERE cv.account_id=${accountId}::uuid AND cv.contact_id=c.id AND cv.channel='instagram' AND cv.instagram_account_id IS NOT NULL)`);
  }else if(channel==='whatsapp'){
    // A campaign needs a WhatsApp address; phone-less Instagram-only contacts are never recipients.
    conditions.push(Prisma.sql`(c.phone_normalized<>'' OR c.wa_user_id IS NOT NULL)`);
  }
  if(audience.excludeTagIds?.length)conditions.push(Prisma.sql`NOT EXISTS(SELECT 1 FROM contact_tags t WHERE t.account_id=${accountId}::uuid AND t.contact_id=c.id AND t.tag_id IN (${jsonIds(audience.excludeTagIds)}))`);
  if(audience.skipRecentDays&&audience.skipRecentDays>0)conditions.push(Prisma.sql`NOT ${recentlyMessagedSql(accountId,audience.skipRecentDays)}`);
  if(audience.onlyOptedIn)conditions.push(optedInSql(accountId));
  if(audience.countries?.length)conditions.push(inCountriesSql(Prisma.sql`c.phone_normalized`,audience.countries));
  return conditions;
}

interface CsvSendRow{ord:number;phone:string;vals:Record<string,string>;media?:string|null;media_err?:string|null}
/**
 * Normalised CSV send rows (one per row, or one per number unless duplicates are allowed); refuses a bad number.
 * With `mediaColumn` each row also carries its own header link, or the reason it has none that can be used.
 */
export function csvSendRows(audience:CampaignInput['audience'],mediaColumn?:string):{byPhone:Map<string,{phone:string;name:string|null}>;sendRows:CsvSendRow[]}{
  const appOrigin=mediaColumn?new URL(process.env.APP_URL||process.env.NEXT_PUBLIC_SITE_URL||'http://localhost:3000').origin:'';
  const mediaOf=(values:Record<string,string>|undefined)=>{
    if(!mediaColumn)return {};
    const link=values&&Object.hasOwn(values,mediaColumn)?values[mediaColumn].trim():'';
    const problem=personMediaLinkProblem(link,appOrigin);
    return problem?{media:null,media_err:PERSON_MEDIA_MESSAGES[problem]}:{media:link,media_err:null};
  };
  const byPhone=new Map<string,{phone:string;name:string|null}>();
  const sendRows:CsvSendRow[]=[];
  for(const row of audience.csvContacts??[]){
    if(!/^\+?[\d\s().-]+$/.test(row.phone))invalid('CSV phones must contain international numbers');
    const phone=normalizePhone(row.phone);if(!isValidE164(phone))invalid('CSV phones must contain 8–15 international digits');
    const repeat=byPhone.has(phone);
    if(!repeat)byPhone.set(phone,{phone,name:row.name?.trim()||null});
    if(!repeat||audience.allowDuplicates)sendRows.push({ord:sendRows.length,phone,vals:row.values??{},...mediaOf(row.values)});
  }
  return {byPhone,sendRows};
}

/**
 * How many recipients a campaign with this audience would get now, by the same rules createCampaign
 * applies (so the count matches what is sent). Read-only: a CSV row counts unless its number belongs to an
 * existing contact that the rules leave out (a new number becomes a fresh contact at creation).
 */
export async function campaignReach(scope:TenantContext,raw:unknown,now=new Date()):Promise<{count:number;timeZone:string;dailyLimit:DailyLimit|null;ownLimit?:OwnLimit;times?:SendTimePreview;numbers?:NumberShare[];fallbackPeople?:number}>{
  const parsed=z.object({audience:audienceSchema,whatsappConfigId:z.string().uuid().optional(),
    /** Backlog 92: also count whose zone is not known and whose time is already over; `scheduledAt` as for creation. */
    sendTime:sendTimeSchema.optional(),numbers:numberChoiceSchema.optional(),scheduledAt:z.string().datetime({offset:true}).optional(),fallbackMax:fallbackMaxSchema.optional()}).strict().safeParse(raw);
  if(!parsed.success)invalid('Invalid campaign configuration');
  const {audience,sendTime,scheduledAt,fallbackMax}=parsed.data;
  if(sendTime&&!campaignLocalTimeEnabled())invalid(LOCAL_TIME_OFF);
  if(audience.type!=='csv'&&audience.allowDuplicates)invalid('Duplicates can only be allowed for a CSV audience');
  return withTenant(scope,async tx=>{
    const configId=parsed.data.whatsappConfigId??await defaultNumberId(tx,scope.accountId);
    await assertCampaignNumbers(tx,scope,[configId]);
    const timeZone=await workspaceTimezone(tx,scope.accountId);
    let count:number;
    let groups:{zone_key:string;n:number}[]=[];
    let people:{from:Prisma.Sql;where:Prisma.Sql}|null=null;
    if(audience.type==='csv'){
      const {sendRows}=csvSendRows(audience);
      people={from:Prisma.sql`jsonb_to_recordset(${JSON.stringify(sendRows.map(r=>({phone:r.phone})))}::jsonb) AS x(phone text)
        LEFT JOIN contacts c ON c.account_id=${scope.accountId}::uuid AND c.phone_normalized=x.phone`,
        // A new number never opted in, and its country is told from the row.
        where:Prisma.sql`(c.id IS NULL AND ${!audience.onlyOptedIn} AND ${audience.countries?.length?inCountriesSql(Prisma.sql`x.phone`,audience.countries):Prisma.sql`true`})
          OR (c.id IS NOT NULL AND ${Prisma.join(sendableConditions(scope.accountId,audience),' AND ')})`};
      const rows=Prisma.sql`FROM ${people.from} WHERE ${people.where}`;
      const [{n}]=await tx.$queryRaw<{n:number}[]>(Prisma.sql`SELECT count(*)::int AS n ${rows}`);
      count=Math.min(n,CAMPAIGN_LIMITS.recipients+1);
      if(sendTime)groups=await tx.$queryRaw(Prisma.sql`SELECT left(x.phone,4) AS zone_key, count(*)::int AS n ${rows} GROUP BY 1`);
    }else{
      const {from,where}=await audienceSource(tx,scope,{audience});
      const [{n}]=await tx.$queryRaw<{n:number}[]>(Prisma.sql`SELECT count(*)::int AS n FROM (SELECT 1 FROM ${from} WHERE ${where} LIMIT ${CAMPAIGN_LIMITS.recipients+1}) m`);
      count=n;
      people={from,where};
      if(sendTime)groups=await zoneGroups(tx,from,where);
    }
    const own=await sendingOwnLimit(tx,scope.accountId,configId,new Date());
    const choice=parsed.data.numbers;
    const numbers=choice?await numberShares(tx,scope.accountId,choice.mode,await campaignNumbers(tx,scope,choice,configId),count,people,new Date()):null;
    return {count,timeZone,dailyLimit:await numberDailyLimit(tx,scope.accountId,configId),...(own?{ownLimit:own}:{}),...(numbers?{numbers}:{}),
      ...(sendTime?{times:previewTimes(groups,sendTime,scheduledAt?startOfChosenDay(new Date(scheduledAt),timeZone,now):now,timeZone)}:{}),
      // "Up to N people may get an SMS" (v2.3-d): everybody could fail, but no more than the maximum get one.
      ...(fallbackMax&&sendFallbackEnabled()?{fallbackPeople:Math.min(count,fallbackMax)}:{})};
  },getWorkerPrisma());
}

const LOCAL_TIME_OFF='Sending at a time where each person is is not available';
/** How many people of an audience (audienceSource) have which start of a number, which tells their time zone. */
const zoneGroups=(tx:TenantTransaction,from:Prisma.Sql,where:Prisma.Sql)=>
  tx.$queryRaw<{zone_key:string;n:number}[]>(Prisma.sql`SELECT ${zoneKeySql} AS zone_key, count(*)::int AS n FROM ${from} WHERE ${where} GROUP BY 1`);

/** A sending number's daily messaging limit (its stored Meta tier) and how many people it reached from campaigns in the last 24 hours. */
export interface DailyLimit{perDay:number;sentLast24h:number}

/**
 * This number's daily limit, so the wizard can warn before a campaign that
 * would not fit in what is left today; null when the tier is unknown or unlimited. An estimate: it counts
 * the distinct people this workspace's campaigns reached from that number in the last 24 hours.
 */
export async function numberDailyLimit(tx:TenantTransaction,accountId:string,configId:string|null):Promise<DailyLimit|null>{
  const [number]=await tx.$queryRaw<{id:string;messaging_limit_tier:string|null}[]>`
    SELECT id::text AS id, messaging_limit_tier FROM whatsapp_config
    WHERE account_id=${accountId}::uuid AND status='connected' AND id=${configId}::uuid`;
  const limit=parseMessagingLimit(number?.messaging_limit_tier);
  if(!number||limit?.kind!=='tier')return null;
  // Meta counts all numbers of a WhatsApp account together (backlog 79 and 74, with their switches).
  const [{n}]=await tx.$queryRaw<{n:number}[]>`SELECT count(DISTINCT r.contact_id)::int AS n
    FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
    WHERE r.account_id=${accountId}::uuid AND r.sent_at > now() - interval '24 hours' AND (${personNumberSql}=${number.id}::uuid
      OR (${campaignDailyLimitEnabled()||campaignMultiNumberEnabled()} AND ${personNumberSql} IN (SELECT o.id FROM whatsapp_config o JOIN whatsapp_config w ON w.account_id=o.account_id AND w.waba_id=o.waba_id
        WHERE o.account_id=${accountId}::uuid AND w.id=${number.id}::uuid)))`;
  return {perDay:limit.perDay,sentLast24h:n};
}

/** The own daily limit of the number a campaign goes out from, and what is used of it on the day of `at` (backlog 79). */
export type OwnLimit={perDay:number;usedToday:number};
async function sendingOwnLimit(tx:TenantTransaction,accountId:string,configId:string|null,at:Date):Promise<OwnLimit|null>{
  const [number]=await tx.$queryRaw<{id:string}[]>`SELECT id::text AS id FROM whatsapp_config
    WHERE account_id=${accountId}::uuid AND (id=${configId}::uuid OR (${configId}::uuid IS NULL AND is_default))`;
  return number?ownDailyLimit(tx,accountId,number.id,at):null;
}

/**
 * Refuses a campaign that its number's own limit would spread over more than 30 days, or past the end of its offer.
 * `times`: with a time per person (backlog 92) the last ones can be a day later, also without a limit.
 */
async function assertFitsDailyLimit(tx:TenantTransaction,accountId:string,configId:string|null,people:number,start:Date,
  window:SendWindow|null,offerEnds:number[],times:SendTimePreview|null):Promise<void>{
  const own=await sendingOwnLimit(tx,accountId,configId,start);
  const sendingDays=own?campaignDays(people,own.perDay,own.usedToday):1;
  if(times&&offerEnds.some(end=>end<=Date.parse(times.lastAt)+(sendingDays-1)*86_400_000))
    invalid('The offer ends before the last people get this campaign at their time. Choose a later end or an earlier time');
  if(!own)return;
  const days=sendingDays+(times?.extraDays??0);
  if(days>MAX_CAMPAIGN_DAYS)invalid(`This campaign would need about ${days} days with your daily limit of ${own.perDay} campaign messages for this number; the most is ${MAX_CAMPAIGN_DAYS}. Raise the limit or choose a smaller audience`);
  if(days===1||!offerEnds.length||times)return;
  const timeZone=await workspaceTimezone(tx,accountId);
  let last=start;
  for(let day=1;day<days;day++)last=nextDayStart(last,timeZone,window);
  if(offerEnds.some(end=>end<=last.getTime()))invalid(`The offer ends before the last day of this campaign: with your daily limit it needs about ${days} days. Choose a later end, raise the limit or choose a smaller audience`);
}

type PersonMapping=Exclude<CampaignInput['variables'][string],{type:'static'}>;
/** One person's own value for a mapping, as stored: NULL or blank when they have none. */
function personValueSql(accountId:string,v:PersonMapping):Prisma.Sql{
  if(v.type==='field')return FIELD_COLUMNS[v.value];
  if(v.type==='csv_column')return Prisma.sql`x.vals->>${v.value}`;
  return Prisma.sql`(SELECT v.value FROM contact_custom_values v WHERE v.account_id=${accountId}::uuid AND v.contact_id=c.id AND v.custom_field_id=${v.value}::uuid)`;
}
/** A missing value: none at all, or only spaces. */
const isMissingSql=(value:Prisma.Sql)=>Prisma.sql`COALESCE(${value},'') ~ '^\\s*$'`;

/** People with a missing value that has no fallback text; null when no variable can be missing. */
export function missingSql(accountId:string,input:Pick<CampaignInput,'variables'>,keys:string[]):Prisma.Sql|null{
  const parts=keys.flatMap(key=>{
    const v=input.variables[key];
    return v.type==='static'||v.fallback?[]:[isMissingSql(personValueSql(accountId,v))];
  });
  return parts.length?Prisma.sql`(${Prisma.join(parts,' OR ')})`:null;
}

/** Each recipient's frozen template parameters as a SQL jsonb array, resolved per contact row. */
export function paramsSql(accountId:string,input:Pick<CampaignInput,'variables'>,keys:string[],fallbackOn:boolean):Prisma.Sql{
  if(!keys.length)return Prisma.sql`'[]'::jsonb`;
  // left(…,1025) bounds each stored value; anything over 1,024 characters is rejected after the insert.
  return Prisma.sql`jsonb_build_array(${Prisma.join(keys.map(key=>{
    const v=input.variables[key];
    if(v.type==='static')return Prisma.sql`${v.value}::text`;
    const value=personValueSql(accountId,v);
    if(fallbackOn&&v.fallback)return Prisma.sql`left(CASE WHEN ${isMissingSql(value)} THEN ${v.fallback}::text ELSE ${value} END,1025)`;
    return Prisma.sql`left(COALESCE(${value},''),1025)`;
  }))})`;
}

/**
 * Backlog 341: whether a message (each version of an A/B test) carries one code per person. Refuses, never ignores: with the
 * switch off, a code nothing in the message shows, or a place for the code without its percent and hours (people would get
 * the placeholder itself).
 */
export function assertOneTimeCodes(versions:{template:ReturnType<typeof assertMessageTemplate>;variables:CampaignInput['variables'];extras:CampaignSendExtras}[]):boolean{
  let used=false;
  for(const {template,variables,extras} of versions){
    const inText=Object.values(variables).some(v=>(v.type==='static'?v.value:v.fallback)?.includes(ONE_TIME_CODE_TOKEN));
    if(!inText&&!extras.oneTimeCode)continue;
    if(!oneTimeCodesEnabled())invalid('One-time codes are not available');
    if(!extras.oneTimeCode)invalid('Set the percent and the hours of the one-time code');
    if(!inText&&!templateSendNeeds(template).couponButtons.length)invalid('Nothing in this message shows the one-time code: use it in a variable or choose a template with a copy code button');
    used=true;
  }
  return used;
}

/** Backlog 357: whether a message shows each person's recommended product. Refused, never ignored, while the switch is off: people would get the placeholder itself. */
export function assertProductPicks(versions:{variables:CampaignInput['variables']}[]):boolean{
  const used=versions.some(({variables})=>usesPickToken(Object.values(variables).map(v=>v.type==='static'?v.value:v.fallback)));
  if(used&&!productPicksEnabled())invalid('Recommended products are not available');
  return used;
}

/** The campaign this workspace already created for a client request id, if any. */
export async function existingCampaign(tx:TenantTransaction,accountId:string,clientRequestId:string|undefined):Promise<{id:string;duplicate:true}|null>{
  if(!clientRequestId)return null;
  const [row]=await tx.$queryRaw<{id:string}[]>`SELECT id FROM broadcasts WHERE account_id=${accountId}::uuid AND client_request_id=${clientRequestId}::uuid`;
  return row?{id:row.id,duplicate:true}:null;
}

/** What version B sends, checked; `keys` is the order its values are frozen in. */
interface VersionB{id:string;template:ReturnType<typeof assertMessageTemplate>;keys:string[];variables:CampaignInput['variables'];extras:Record<string,unknown>;headerMediaUrl:string|undefined;tracked:boolean}

/** Template variables as stored on a campaign or a version: the mappings, plus the send extras when there are any. */
const storedVariables=(variables:CampaignInput['variables'],extras:object)=>JSON.stringify(Object.keys(extras).length?{...variables,[CAMPAIGN_SEND_EXTRAS_KEY]:extras}:variables);

/**
 * Version B of an A/B test, held to every rule version A passed, and fair to compare with it: an approved template of
 * the same category, sent from the same number, that is not the same message. Refuses otherwise.
 */
async function checkVersionB(tx:TenantTransaction,scope:TenantContext,b:NonNullable<CampaignInput['abTest']>,
  a:{template:ReturnType<typeof assertMessageTemplate>;variables:CampaignInput['variables'];extras:object;headerMediaUrl:string|undefined},
  numberId:string|null|undefined,when:number):Promise<Omit<VersionB,'id'>>{
  const {accountId}=scope;
  const rows=await tx.$queryRaw<unknown[]>`SELECT * FROM message_templates WHERE account_id=${accountId}::uuid AND id=${b.templateId}::uuid FOR SHARE`;
  if(!rows[0])throw new AuthError('Template unavailable',404,'not_found');
  const template=assertMessageTemplate(rows[0],'campaign creation');
  if(templateUnavailable(template))invalid(`The template of version B is ${String(template.status).toLowerCase()} in Meta and cannot be sent; choose an approved template`);
  if(template.status!=='APPROVED')invalid('Choose an approved template for version B');
  const refusal=templateSendRefusal(template,'campaign');if(refusal)invalid(refusal);
  if(String(template.category??'').toUpperCase()!==String(a.template.category??'').toUpperCase())invalid('Both versions of an A/B test must use templates of the same category');
  const wabaA=(a.template as {waba_id?:string|null}).waba_id,wabaB=(template as {waba_id?:string|null}).waba_id;
  // With no number connected yet there is none to check each template against.
  if(wabaA&&wabaB&&wabaA!==wabaB)invalid('Both versions of an A/B test must use templates of the same WhatsApp account');
  await campaignNumberId(tx,scope,numberId,template as {waba_id?:string|null});
  const keys=campaignVariableKeys(template);
  if(Object.keys(b.variables).length!==keys.length||keys.some(key=>!Object.hasOwn(b.variables,key)))invalid('Variable mappings must match every template body placeholder');
  const extras=parseCampaignSendExtras(b.sendExtras,when);
  if(!extras.ok)invalid(extras.error);
  await assertOwnedIds(tx,accountId,'custom_fields',keys.flatMap(key=>b.variables[key].type==='custom_field'?[b.variables[key].value]:[]));
  const headerMediaUrl=b.headerMediaUrl??(template.header_media_url?.trim()||undefined);
  await assertMedia(tx,accountId,headerMediaUrl);
  for(const card of extras.value.cards??[])await assertMedia(tx,accountId,card.headerMediaUrl);
  try{assertCampaignSample(template,extras.value,headerMediaUrl);}
  catch(error){
    invalid(templateKindOf(template)==='standard'||!(error instanceof Error)?'Template send parameters of version B are incomplete; check header media, body variables and link buttons':error.message);
  }
  if(template.id===a.template.id&&headerMediaUrl===a.headerMediaUrl&&JSON.stringify(extras.value)===JSON.stringify(a.extras)
    &&keys.every(key=>b.variables[key].type===a.variables[key].type&&b.variables[key].value===a.variables[key].value))
    invalid('Both versions are the same message; change the template or its values in version B');
  return {template,keys,variables:b.variables,extras:extras.value as Record<string,unknown>,headerMediaUrl,tracked:trackedButtonIndex(template)>=0};
}

/**
 * The authenticated server owns audience resolution, frozen parameters and the initial durable job.
 * A scheduled campaign freezes its recipients now and its job waits until `scheduledAt`;
 * consent is checked again when each recipient is sent.
 * With `whenApproved` (TEMPLATE_APPROVAL_AUTOSEND_ENABLED) and a template still in review, the campaign is stored
 * paused as 'awaiting_template' with no job; the approval queues it (lib/broadcasts/awaiting-template).
 * With `abTest` (CAMPAIGN_AB_TEST_ENABLED) half of the contacts get a second message version; each recipient's is
 * fixed here (broadcast_recipients.variant_id). With `abTest.holdout` a share of them is 'held' with both versions'
 * values frozen, until lib/broadcasts/ab-winner gives them the better version.
 * A person skipped for a missing value or an unusable link of their own (v3.1-a) is stored as failed with our own reason code,
 * so the campaign's counts still add up.
 */
export async function createCampaign(scope:TenantContext,raw:unknown,now=new Date()):Promise<{id:string;duplicate?:true}>{
  if(!scope.userId||!scope.role||!hasMinRole(scope.role,'agent'))throw new ForbiddenError('Campaign creation requires an agent role');
  const parsed=inputSchema.safeParse(raw);if(!parsed.success)invalid('Invalid campaign configuration');
  const input=parsed.data;
  const abTest=input.abTest??null;
  // Refused, never ignored: ignoring it would send version A to everyone.
  if(abTest&&!campaignAbTestEnabled())invalid('A/B tests are not available');
  if(input.utm&&Object.values(input.utm).some(Boolean)&&!campaignListToolsEnabled())invalid('Link tags are not available');
  // Refused, never ignored: ignoring it would send without the cap the member set.
  if(input.costCap&&!campaignCostCapEnabled())invalid('Cost caps are not available');
  // Refused, never ignored: ignoring it would send to everyone at once.
  const sendTime:SendTime|null=input.sendTime??null;
  if(sendTime){
    if(!campaignLocalTimeEnabled())invalid(LOCAL_TIME_OFF);
    if(input.sendWindow)invalid('A time where each person is replaces the send window; choose one of the two');
    if(abTest?.holdout)invalid('A time where each person is cannot be combined with holding people back in an A/B test');
  }
  // Refused, never ignored: the replies would go to the bots or somebody else.
  if((input.replies||input.quietUntilReply)&&!campaignReplyRoutingEnabled())invalid('Choosing who gets the replies is not available');
  const fallback=parseCampaignFallback(input.fallback);
  const mappings=[...Object.values(input.variables),...Object.values(abTest?.variables??{})];
  // Refused, never ignored: ignoring them would send people an empty value or everyone the same file.
  const fallbackOn=campaignFallbackValuesEnabled();
  if(!fallbackOn&&(input.missingValues==='skip'||mappings.some(v=>v.type!=='static'&&v.fallback)))invalid('Fallback values are not available');
  if(abTest&&input.missingValues==='skip')invalid('Skipping people with a missing value cannot be combined with an A/B test; add fallback texts or send with the value left empty');
  const missingMode:MissingValueMode|null=fallbackOn?input.missingValues??(abTest?'send_empty':'skip'):null;
  const mediaColumn=input.headerMediaColumn;
  if(mediaColumn){
    if(!campaignMediaPerPersonEnabled())invalid('A picture or file per person is not available');
    if(input.audience.type!=='csv')invalid('A picture or file per person needs a CSV audience');
    if(abTest)invalid('A picture or file per person cannot be combined with an A/B test');
  }
  if(Object.keys(input.variables).length>CAMPAIGN_LIMITS.variables||Object.keys(abTest?.variables??{}).length>CAMPAIGN_LIMITS.variables)invalid('Too many template variables');
  if(input.audience.type!=='csv'&&mappings.some(v=>v.type==='csv_column'))invalid('CSV columns can only be used with a CSV audience');
  if(input.audience.type!=='csv'&&input.audience.allowDuplicates)invalid('Duplicates can only be allowed for a CSV audience');
  // A CSV adds people who may never have written to the business: the sender must confirm their consent.
  if(input.audience.type==='csv'&&input.audience.consentConfirmed!==true)invalid('Confirm that these people agreed to get WhatsApp messages from you');
  if(input.audience.type!=='csv'&&input.audience.consentConfirmed)invalid('Consent is confirmed only for a CSV audience');
  if(input.audience.type==='csv'){
    const columns=new Set(input.audience.csvContacts!.flatMap(row=>Object.keys(row.values??{})));
    const missing=mappings.find(v=>v.type==='csv_column'&&!columns.has(v.value));
    if(missing)invalid(`The CSV has no "${missing.value}" column; map that variable again`);
    if(mediaColumn&&!columns.has(mediaColumn))invalid(`The CSV has no "${mediaColumn}" column; choose the column with the pictures or files again`);
  }
  const chosenAt=parseSchedule(input.scheduledAt,now);
  return withTenant(scope,async tx=>{
    const role=scope.userId?await memberAreaRole(tx,scope.accountId,scope.userId,'campaigns'):null;
    if(!role||!hasMinRole(role,'agent'))throw new ForbiddenError('Campaign creation requires an active agent membership');
    // A retry or double submit of the same wizard session gets the campaign it already created.
    const existing=await existingCampaign(tx,scope.accountId,input.clientRequestId);
    if(existing)return existing;
    await requireSendingAllowed(tx,scope.accountId);
    await requireFeature(tx, scope.accountId, 'broadcasts');
    // With a time per person only the day counts: whoever's time comes first on it is reached on it.
    const scheduledAt=chosenAt&&sendTime?startOfChosenDay(chosenAt,await workspaceTimezone(tx,scope.accountId),now):chosenAt;
    const templates=await tx.$queryRaw<unknown[]>`SELECT * FROM message_templates WHERE account_id=${scope.accountId}::uuid AND id=${input.templateId}::uuid FOR SHARE`;
    if(!templates[0])throw new AuthError('Template unavailable',404,'not_found');
    const template=assertMessageTemplate(templates[0],'campaign creation');
    // Paused, disabled and rejected templates are refused by Meta on every send: name the reason.
    if(templateUnavailable(template))invalid(`This template is ${String(template.status).toLowerCase()} in Meta and cannot be sent; choose an approved template`);
    const awaiting=template.status==='PENDING'&&input.whenApproved===true&&templateApprovalAutosendEnabled();
    if(template.status!=='APPROVED'&&!awaiting)invalid('Choose an approved template');
    if(awaiting&&scheduledAt)invalid('A campaign that waits for template approval cannot also be scheduled');
    if(awaiting&&sendTime)invalid('A campaign that waits for template approval cannot send at a time where each person is');
    if(input.costCap&&!(await inrPriceExists(tx,template.category)))invalid('A cost cap cannot be set: no message price is available for this template category');
    // A campaign never carries a per-person one-time code.
    const productKind=isProductTemplateKind(template.template_kind)?template.template_kind:null;
    if(productKind){
      if(!productTemplatesEnabled())invalid('Product templates are not available');
      if(abTest)invalid('A product template cannot be used in an A/B test');
      if(awaiting)invalid('A product template must be approved before a campaign is made with it');
    }
    const refusal=templateSendRefusal(template,'campaign',{products:!!productKind});if(refusal)invalid(refusal);
    // The sending number must be this workspace's, and the template must be from its WABA.
    const numberId=await campaignNumberId(tx,scope,input.whatsappConfigId,template as {waba_id?:string|null});
    // Values are frozen in this order: body placeholders, then each carousel card's.
    const keys=campaignVariableKeys(template);
    if(Object.keys(input.variables).length!==keys.length||keys.some(key=>!Object.hasOwn(input.variables,key)))invalid('Variable mappings must match every template body placeholder');
    const numbers=input.numbers?{mode:input.numbers.mode,ids:await campaignNumbers(tx,scope,input.numbers,numberId)}:null;
    const extras=parseCampaignSendExtras(input.sendExtras,(scheduledAt??now).getTime());
    if(!extras.ok)invalid(extras.error);
    // Checked again before each batch (jobs/handlers), in the catalogue of the campaign's own number.
    let products:SendProducts|undefined;
    if(productKind){
      const chosen=extras.value.products;
      if(!productsFitKind(productKind,chosen))invalid(productKind==='product_list'?'Choose the products and give every section a title':'Choose one product');
      products=await resolveCampaignProducts(tx,scope.accountId,numberId,chosen)??undefined;
      if(!products)invalid('A chosen product is hidden or not in the catalogue of the sending number; choose the products again');
      if(numbers){
        const fitting:string[]=[];
        for(const id of numbers.ids)if((await resolveCampaignProducts(tx,scope.accountId,id,chosen))?.catalogId===products!.catalogId)fitting.push(id);
        // "Own number" sends the people of the others from the main one.
        if(numbers.mode==='split'&&fitting.length<numbers.ids.length)invalid('The chosen numbers do not all have the same catalogue; choose one number for a campaign with products');
        numbers.ids=fitting;
      }
    }else if(extras.value.products)invalid('This template does not show products');
    const fieldIds=[...keys.flatMap(key=>input.variables[key].type==='custom_field'?[input.variables[key].value]:[]),...(input.audience.customField?[input.audience.customField.fieldId]:[]),
      ...(fallback?fallbackValueEntries(fallback.rule):[]).flatMap(([,v])=>v.type==='custom_field'?[v.value]:[])];
    await assertOwnedIds(tx,scope.accountId,'tags',[...(input.audience.tagIds??[]),...(input.audience.excludeTagIds??[])]);
    await assertOwnedIds(tx,scope.accountId,'custom_fields',fieldIds);
    // Each person's own file: the campaign itself has no header link, so nobody can get a shared one instead of theirs.
    const personMediaKind=mediaColumn&&templateKindOf(template)==='standard'&&isMediaHeaderKind(template.header_type)?template.header_type:null;
    let sampleMedia:string|undefined;
    if(mediaColumn){
      if(input.headerMediaUrl)invalid('Choose one header file for everyone or one per person, not both');
      if(!personMediaKind)invalid('This template has no picture, video or document header');
      if(awaiting)invalid('A picture or file per person needs an approved template');
      sampleMedia=csvSendRows(input.audience,mediaColumn).sendRows.find(row=>row.media)?.media??undefined;
      if(!sampleMedia)invalid(`No row has a usable https link in column "${mediaColumn}"`);
    }
    const headerMediaUrl=personMediaKind?undefined:input.headerMediaUrl??(template.header_media_url?.trim()||undefined);
    await assertMedia(tx,scope.accountId,headerMediaUrl);
    // A card's own image link (new-arrivals campaigns) is held to the same rule as the header.
    for(const card of extras.value.cards??[])await assertMedia(tx,scope.accountId,card.headerMediaUrl);
    const trackedA=trackedButtonIndex(template)>=0;
    if(scheduledAt||sendTime)await requireFeature(tx,scope.accountId,'campaign_scheduling');
    // Nobody could ever get it: quiet hours hold marketing templates.
    const quiet=sendTime&&String(template.category??'').toUpperCase()==='MARKETING'?(await loadActiveSendGuard(scope.accountId,tx))?.settings:null;
    if(sendTime&&quiet?.quietHoursEnabled&&!quietHoursLeaveTime(sendTime,quiet.quietStart,quiet.quietEnd))
      invalid('Your quiet hours leave no time between the start and the latest time; choose other times');
    const requireTracking=async()=>{
      await requireFeature(tx,scope.accountId,'click_tracking');
      if(!(input.trackedUrl&&validTrackedUrl(input.trackedUrl)))invalid('This template tracks link clicks: enter the HTTPS page the button should open');
    };
    if(trackedA)await requireTracking();
    // Header media, body count and the tracking button are the same for every recipient, so one sample validates the campaign.
    try{assertCampaignSample(template,{...extras.value,products},sampleMedia??headerMediaUrl);}
    catch(error){
      // Standard templates keep the general hint; the new kinds name the missing value (location, offer end, card).
      invalid(templateKindOf(template)==='standard'||!(error instanceof Error)?'Template send parameters are incomplete; check header media, body variables and link buttons':error.message);
    }
    if(abTest&&awaiting)invalid('An A/B test needs approved templates; this one is still in review');
    const versionB=abTest?await checkVersionB(tx,scope,abTest,{template,variables:input.variables,extras:extras.value,headerMediaUrl},numberId??input.whatsappConfigId,(scheduledAt??now).getTime()):null;
    if(versionB?.tracked&&!trackedA)await requireTracking();
    if(assertOneTimeCodes([{template,variables:input.variables,extras:extras.value},...(versionB?[versionB]:[])])){
      // Each person's code is a coupon, and only admins create those (POST /api/commerce/coupons): with a custom role, admins of the shop.
      const shopRole=await memberAreaRole(tx,scope.accountId,scope.userId!,'shop');
      if(!shopRole||!hasMinRole(shopRole,'admin'))throw new ForbiddenError('Only an admin can send a campaign with one-time codes');
      if(!(await checkoutOpenTx(tx,scope.accountId)))invalid('One-time codes need your shop checkout: turn it on in Commerce first');
      // One code per row would give a person on several rows several codes.
      if(input.audience.allowDuplicates)invalid('One-time codes do not work when the CSV sends once per row: turn off "Allow duplicate numbers"');
    }
    if(assertProductPicks([{variables:input.variables},...(versionB?[versionB]:[])])
      &&!(await tx.$queryRaw<unknown[]>`SELECT 1 FROM shop_storefronts WHERE account_id=${scope.accountId}::uuid AND published LIMIT 1`).length)
      invalid('Recommended products need your shop: publish it in Commerce first');
    // Both versions of an A/B test have one category.
    const fallbackRule=fallback?await checkFallbackInput(tx,scope.accountId,role,fallback,countsAsMarketing(template.category)):null;
    const holdout=abTest?.holdout??null;
    if(holdout&&versionB){
      if(holdout.metric==='click'&&!(trackedA&&versionB.tracked))invalid('Both versions need a tracked link button to choose the winner by clicks');
      // An offer must still run when the held back people get it, or the winner could not be sent.
      const releaseAt=(scheduledAt??now).getTime()+holdout.waitHours*3_600_000;
      if(!parseCampaignSendExtras(input.sendExtras,releaseAt).ok||!parseCampaignSendExtras(abTest!.sendExtras,releaseAt).ok)
        invalid('The offer ends before the held back people get their message; choose a later end or a shorter wait');
    }
    const {from,where,order,frozen}=await audienceSource(tx,scope,input,'whatsapp',{mediaColumn});
    const [{matched}]=await tx.$queryRaw<{matched:number}[]>(Prisma.sql`SELECT count(*)::int AS matched FROM (SELECT 1 FROM ${from} WHERE ${where} LIMIT ${CAMPAIGN_LIMITS.recipients+1}) m`);
    if(!matched)invalid('No contacts match this audience');
    if(matched>CAMPAIGN_LIMITS.recipients)invalid(`Campaigns support at most ${CAMPAIGN_LIMITS.recipients.toLocaleString('en')} recipients`);
    await requireWithinLimit(tx,scope.accountId,'campaign_recipients',matched);
    // The month's message and active-contact allowance (manual replies and inbound are never gated).
    await requireCampaignSendRoom(tx,scope.accountId,matched);
    // A held person keeps both versions' values until one wins.
    if(matched*(holdout?keys.length+versionB!.keys.length:Math.max(keys.length,versionB?.keys.length??0))>CAMPAIGN_LIMITS.parameterCells)invalid('This audience is too large for this many template variables; narrow the audience or use fewer variables');
    // Counted in contacts, so a contact on several CSV rows is wholly held or wholly in the sample.
    let heldCount=0;
    if(holdout){
      const [{contacts}]=await tx.$queryRaw<{contacts:number}[]>(Prisma.sql`SELECT count(DISTINCT c.id)::int AS contacts FROM ${from} WHERE ${where}`);
      heldCount=Math.floor(contacts*holdout.percent/100);
      if(!heldCount)invalid('This audience is too small to hold people back; turn that off or choose a larger audience');
    }
    const {csvContacts:_,...audienceFilter}=input.audience;void _;
    const trackedUrl=trackedA||versionB?.tracked?input.trackedUrl!:null;
    const utm=trackedUrl&&campaignListToolsEnabled()?input.utm??null:null;
    // Quiet hours run in the workspace's time zone as it is now; the campaign keeps that zone.
    const window=input.sendWindow?{...input.sendWindow,timeZone:await workspaceTimezone(tx,scope.accountId)}:null;
    const csvConsent=input.audience.type==='csv';
    const failedTag=campaignFailureTagEnabled()?input.failedTag??null:null;
    if(failedTag){
      const tags=await tx.$queryRaw<{id:string}[]>`SELECT id FROM tags WHERE account_id=${scope.accountId}::uuid AND id=${failedTag.tagId}::uuid AND archived_at IS NULL`;
      if(!tags[0])invalid('Choose a tag from this workspace');
    }
    if(input.replies&&!(await assertReplyTarget(tx,scope.accountId,input.replies.assignTo)))invalid('Choose a teammate or team of this workspace for the replies');
    // A waiting campaign keeps only a header link the member chose: the wizard copies the template's own into the
    // input, and that one may be replaced before Meta approves the template.
    const chosenMedia=awaiting&&input.headerMediaUrl&&input.headerMediaUrl!==template.header_media_url?.trim()?input.headerMediaUrl:null;
    const times=sendTime?previewTimes(await zoneGroups(tx,from,where),sendTime,scheduledAt??now,await workspaceTimezone(tx,scope.accountId)):null;
    // Each number by itself: its people wait for the next day when it is full, the others go on.
    const shares=numbers?await numberShares(tx,scope.accountId,numbers.mode,numbers.ids,matched,{from,where},scheduledAt??now):[{id:numberId??input.whatsappConfigId??null,people:matched}];
    for(const share of shares)await assertFitsDailyLimit(tx,scope.accountId,share.id,share.people,scheduledAt??now,window,
      [extras.value,versionB?.extras].flatMap(e=>typeof e?.offerExpirationTimeMs==='number'?[e.offerExpirationTimeMs-(holdout?holdout.waitHours*3_600_000:0)]:[]),times);
    // A concurrent create with the same request id waits on the unique index; the loser returns the winner's campaign.
    const broadcasts=await tx.$queryRaw<{id:string}[]>`INSERT INTO broadcasts(account_id,user_id,name,template_name,template_language,template_variables,audience_filter,status,scheduled_at,total_recipients,tracked_url,whatsapp_config_id,client_request_id,
        skip_recent_days,send_window_start,send_window_end,send_window_time_zone,csv_consent_user_id,csv_consent_at,paused_at,pause_reason,awaiting_template_category,awaiting_header_media_url,awaiting_header_type,
        failed_tag_id,failed_tag_invalid_only,utm_source,utm_medium,utm_campaign,cost_cap_minor,missing_value_mode,person_media_kind,reply_assign_to,reply_mode,quiet_until_reply,send_time_mode,local_start,local_latest,header_media_url,number_mode,fallback_rule,fallback_max)
      VALUES(${scope.accountId}::uuid,${scope.userId}::uuid,${input.name},${template.name},${template.language||'en_US'},${storedVariables(input.variables,extras.value)}::jsonb,${JSON.stringify({...audienceFilter,...frozen})}::jsonb,${awaiting?'paused':scheduledAt?'scheduled':'sending'},${scheduledAt},0,${trackedUrl},${numberId}::uuid,${input.clientRequestId??null}::uuid,
        ${input.audience.skipRecentDays??0}::smallint,${window?.start??null}::smallint,${window?.end??null}::smallint,${window?.timeZone??null},${csvConsent?scope.userId:null}::uuid,${csvConsent?now:null}::timestamptz,
        ${awaiting?now:null}::timestamptz,${awaiting?'awaiting_template':null},${awaiting?template.category??null:null},${chosenMedia},${awaiting?template.header_type||'none':null},
        ${failedTag?.tagId??null}::uuid,${failedTag?.onlyNotOnWhatsapp===true},${utm?.source??null},${utm?.medium??null},${utm?.campaign??null},${input.costCap?.capMinor??null}::bigint,${missingMode},${personMediaKind},
        ${input.replies?JSON.stringify(input.replies.assignTo):null}::jsonb,${input.replies?.mode??null},${input.quietUntilReply===true},${sendTime?.mode??null},${sendTime?.start??null}::smallint,${sendTime?.latest??null}::smallint,
        ${!awaiting&&!versionB&&headerMediaUrl&&headerMediaUrl.length<=2048?headerMediaUrl:null},${numbers?.mode??null},${fallbackRule&&JSON.stringify(fallbackRule)}::jsonb,${fallbackRule?fallback!.max:null}::int)
      ON CONFLICT (account_id,client_request_id) DO NOTHING RETURNING id`;
    if(!broadcasts[0]){
      const winner=await existingCampaign(tx,scope.accountId,input.clientRequestId);
      if(winner)return winner;
      throw new AuthError('Campaign could not be created; try again',409,'campaign_conflict');
    }
    const id=broadcasts[0].id;
    /**
     * A/B test: both versions, then every recipient with its version and that version's values. Contacts are ranked by a
     * hash of the campaign and the contact and take A, B, A, B…: even to within one contact, and a contact on two CSV
     * rows gets one version. Decided here only; retry, pause and resume read variant_id.
     * With a hold-out the first `heldCount` contacts of that ranking are held instead: no version yet, and A's values
     * followed by B's (split_at says where to cut).
     */
    const insertVersionedRecipients=async()=>{
      const b=versionB!;
      const version=async(position:number,v:{template:{name:string;language?:string|null};variables:CampaignInput['variables'];extras:object;headerMediaUrl:string|undefined;tracked:boolean})=>{
        const [row]=await tx.$queryRaw<{id:string}[]>`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language,template_variables,header_media_url,click_tracked)
          VALUES(${scope.accountId}::uuid,${id}::uuid,${position}::smallint,${v.template.name},${v.template.language||'en_US'},${storedVariables(v.variables,v.extras)}::jsonb,
            ${v.headerMediaUrl&&v.headerMediaUrl.length<=2048?v.headerMediaUrl:null},${v.tracked}) RETURNING id::text AS id`;
        return row.id;
      };
      const idA=await version(0,{template,variables:input.variables,extras:extras.value,headerMediaUrl,tracked:trackedA});
      const idB=await version(1,b);
      const isA=Prisma.sql`(dense_rank() OVER ab - 1) % 2 = 0`;
      const paramsA=paramsSql(scope.accountId,input,keys,fallbackOn),paramsB=paramsSql(scope.accountId,b,b.keys,fallbackOn);
      const whenHeld=(value:Prisma.Sql)=>heldCount?Prisma.sql`WHEN dense_rank() OVER ab <= ${heldCount}::int THEN ${value} `:Prisma.empty;
      if(holdout)await tx.$executeRaw`INSERT INTO broadcast_ab_holdouts(account_id,broadcast_id,hold_percent,metric,wait_hours,split_at)
        VALUES(${scope.accountId}::uuid,${id}::uuid,${holdout.percent}::smallint,${holdout.metric},${holdout.waitHours}::smallint,${keys.length}::smallint)`;
      return tx.$executeRaw(Prisma.sql`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,template_params,click_token,variant_id${numbers?Prisma.sql`,whatsapp_config_id`:Prisma.empty})
        SELECT ${scope.accountId}::uuid,${id}::uuid,c.id,${heldCount?Prisma.sql`CASE ${whenHeld(Prisma.sql`'held'`)}ELSE 'pending' END`:Prisma.sql`'pending'`},
          CASE ${whenHeld(Prisma.sql`${paramsA} || ${paramsB}`)}WHEN ${isA} THEN ${paramsA} ELSE ${paramsB} END,${token},
          CASE ${whenHeld(Prisma.sql`NULL::uuid`)}WHEN ${isA} THEN ${idA}::uuid ELSE ${idB}::uuid END${numbers?Prisma.sql`,${numberForContactSql(scope.accountId,numbers.mode,numbers.ids,id)}`:Prisma.empty}
        FROM ${from} WHERE ${where}
        WINDOW ab AS (ORDER BY md5(${id}::text || ':' || c.id::text))
        ORDER BY ${order} LIMIT ${CAMPAIGN_LIMITS.recipients+1}`);
    };
    // 122 random bits per recipient when tracking; the token is the button's {{1}}.
    const token=trackedUrl?Prisma.sql`replace(gen_random_uuid()::text,'-','')`:Prisma.sql`NULL`;
    /** v3.1-a: a person with a missing value or an unusable link of their own is stored failed with the reason, never sent. */
    const missing=missingMode==='skip'?missingSql(scope.accountId,input,keys):null;
    const insertPersonalisedRecipients=()=>{
      const mediaBad=personMediaKind?Prisma.sql`x.media IS NULL`:Prisma.sql`false`;
      const missingValue=missing??Prisma.sql`false`;
      return tx.$executeRaw(Prisma.sql`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,template_params,click_token,error_message,error_code,header_media_url${numbers?Prisma.sql`,whatsapp_config_id`:Prisma.empty})
        SELECT ${scope.accountId}::uuid,${id}::uuid,c.id,CASE WHEN ${mediaBad} OR ${missingValue} THEN 'failed' ELSE 'pending' END,
          ${paramsSql(scope.accountId,input,keys,fallbackOn)},${token},
          CASE WHEN ${mediaBad} THEN ${personMediaKind?Prisma.sql`x.media_err`:Prisma.sql`NULL::text`} WHEN ${missingValue} THEN ${MISSING_VALUE_SKIP_MESSAGE}::text END,
          CASE WHEN ${mediaBad} THEN ${MEDIA_LINK_SKIP_CODE}::int WHEN ${missingValue} THEN ${MISSING_VALUE_SKIP_CODE}::int END,
          ${personMediaKind?Prisma.sql`x.media`:Prisma.sql`NULL::text`}${numbers?Prisma.sql`,${numberForContactSql(scope.accountId,numbers.mode,numbers.ids,id)}`:Prisma.empty}
        FROM ${from} WHERE ${where} ORDER BY ${order} LIMIT ${CAMPAIGN_LIMITS.recipients+1}`);
    };
    const maySkip=missing!==null||personMediaKind!==null;
    const total=versionB?await insertVersionedRecipients():maySkip?await insertPersonalisedRecipients():await tx.$executeRaw(Prisma.sql`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,template_params,click_token${numbers?Prisma.sql`,whatsapp_config_id`:Prisma.empty})
      SELECT ${scope.accountId}::uuid,${id}::uuid,c.id,'pending',${paramsSql(scope.accountId,input,keys,fallbackOn)},${token}${numbers?Prisma.sql`,${numberForContactSql(scope.accountId,numbers.mode,numbers.ids,id)}`:Prisma.empty}
      FROM ${from} WHERE ${where} ORDER BY ${order} LIMIT ${CAMPAIGN_LIMITS.recipients+1}`);
    // The pre-count ran in this transaction, but rows can change between the two statements.
    if(!total)invalid('No contacts match this audience');
    if(total>CAMPAIGN_LIMITS.recipients)invalid(`Campaigns support at most ${CAMPAIGN_LIMITS.recipients.toLocaleString('en')} recipients`);
    if(maySkip){
      const [{pending}]=await tx.$queryRaw<{pending:number}[]>`SELECT count(*) FILTER (WHERE status='pending')::int AS pending FROM broadcast_recipients
        WHERE account_id=${scope.accountId}::uuid AND broadcast_id=${id}::uuid`;
      if(!pending)invalid('Every person would be skipped: add a fallback text, choose to send with the value left empty, or fix the links');
    }
    if(versionB){
      const [{versions}]=await tx.$queryRaw<{versions:number}[]>`SELECT count(DISTINCT variant_id)::int AS versions FROM broadcast_recipients
        WHERE account_id=${scope.accountId}::uuid AND broadcast_id=${id}::uuid`;
      if(versions!==2)invalid(holdout?'Too few people are left for the test; hold back a smaller share or choose a larger audience':'An A/B test needs at least two different contacts');
    }
    const [tooLong]=await tx.$queryRaw<{found:boolean}[]>`SELECT EXISTS(SELECT 1 FROM broadcast_recipients r, jsonb_array_elements_text(r.template_params) p
      WHERE r.account_id=${scope.accountId}::uuid AND r.broadcast_id=${id}::uuid AND length(p)>1024) AS found`;
    if(tooLong.found)invalid('A resolved template value exceeds 1024 characters');
    await tx.$executeRaw`UPDATE broadcasts SET total_recipients=${total} WHERE id=${id}::uuid`;
    const backupSms=smsStepOf(fallbackRule);
    if(backupSms&&fallback!.optOutInText)
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${scope.accountId}::uuid,${scope.userId}::uuid,'campaigns.sms_opt_out_in_text',${id},${JSON.stringify({broadcast_id:id,template_id:backupSms.template_id})}::jsonb)`;
    if(awaiting){
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${scope.accountId}::uuid,${scope.userId}::uuid,'campaigns.awaiting_template',${id},${JSON.stringify({broadcast_id:id,template_id:template.id})}::jsonb)`;
      return {id};
    }
    // Each version keeps its own header link, so an A/B campaign's job carries none.
    const payload={broadcastId:id,scope:'pending',...(headerMediaUrl&&!versionB?{headerMediaUrl}:{})};
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
      VALUES('broadcast.dispatch',${scope.accountId}::uuid,${JSON.stringify(payload)}::jsonb,${`broadcast:${id}:initial`},${scheduledAt??now})`;
    return {id};
  },getWorkerPrisma());
}
