// A06 (100): a ref link (https://ig.me/m/<username>?ref=<key>) starts its flow also for somebody who already has a chat, behind
// INSTAGRAM_REF_RETURNING_ENABLED. Meta then sends only a messaging_referral notice, no message (process-webhook.ts).
//
// queueRefStart runs in the transaction that stores the key of the link and queues flow.ref_start, once per tap: the key of the job
// is the account, the person and Meta's time of the tap (refTapId). handleFlowRefStart checks everything again, because the chat may
// have changed, and starts at most one flow. That id is also written on the run, so a repeated job finds what it started, and the
// jobs of one chat run one after the other (its lane). Each step sends under its own intent: an unclear send waits in Needs review
// and is never repeated.
//
// The tap is no message of the customer: no unread mark, no alert, no waiting chat, and a closed chat stays closed until the flow
// hands over or the customer writes. It opens the 24 hours for the sends of this run only (channels/sender.ts runOpenedAt).
// The link is a label anybody can change, never proof of anything. Logs: ids and codes, never the link's data.
import { getEntitlements } from '@/lib/billing/entitlements';
import { suspensionReason } from '@/lib/billing/suspension';
import { loadInstagramTarget } from '@/lib/channels/sender';
import { consentKeyword } from '@/lib/contacts/consent';
import { customKeywords, readConsentSettings } from '@/lib/contacts/channel-consent';
import { stopOvertaken } from '@/lib/contacts/consent-order';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { pauseActive } from '@/lib/inbox/automation-pause';
import { chatDeletePending } from '@/lib/inbox/chat-delete-guard';
import { silenceFor } from '@/lib/inbox/inbox-rules';
import { spamProtectionEnabled } from '@/lib/inbox/spam/config';
import { instagramConfig, instagramRefReturningEnabled } from '@/lib/instagram/config';
import { InstagramError } from '@/lib/instagram/errors';
import { INSTAGRAM_WEBHOOK_JOB } from '@/lib/instagram/jobs';
import { normalizeInboundRef, refTapId, splitRefData } from '@/lib/instagram/ref-links';
import { conversationLaneKey } from '@/lib/jobs/lanes';
import { JobHeldError } from '@/lib/jobs/queue';
import { databaseAdmin } from './admin-client';
import { subscribedOn } from './conditions/system';
import { instagramRefExtrasEnabled } from './extra-steps-flag';
import { effectiveTriggers } from './flow-triggers';
import { flowSettingsForEngine, placeIn } from './settings';
import { byPrecedence, instagramFactsFrom, refTriggerMatch } from './triggers';
import type { FlowRow, IgRefTriggerConfig } from './types';
import { effectiveFlow, loadPublishedVersions, type EffectiveFlow } from './versions';

export const FLOW_REF_START_JOB = 'flow.ref_start';
/** An older tap starts nothing: the person has gone on. */
const FRESH_MINUTES = 30;
/** A tap does not start a flow again that started in the chat within this time before it, or since. */
const REPEAT_SECONDS = 60;
/** Meta's clock may be this far ahead of ours (process-webhook.ts tapTime). */
const CLOCK_SECONDS = 10;
/** How soon a start looks again while a message of the customer is still being handled: it may be a STOP. */
const LOOK_AGAIN_MS = 15_000;
/** Meta's `source` of an ig.me link; its pages write it both ways. An ad (ADS) and everything else start nothing here. */
const FROM_LINK = /^SHORTLINKS?$/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/**
 * Queues the start for a tap of a person who has a chat with this account. Otherwise nothing, and the answer is why, as a fixed
 * code; null: queued, or a referral of an ad, which never starts anything here.
 */
export async function queueRefStart(tx: TenantTransaction, from: { accountId: string; instagramAccountId: string; igsid: string },
  referral: Record<string, string>, tappedAt: Date | null): Promise<string | null> {
  if (referral.ad_id || referral.source?.toUpperCase() === 'ADS') return null;
  if (!FROM_LINK.test(referral.source ?? '')) return 'other_source';
  if (!tappedAt) return 'no_time';
  const split = splitRefData(referral.ref);
  // Data with characters nobody may use is dropped here already, so it is never stored; the key still counts.
  const ref = normalizeInboundRef(referral.ref) ?? (split && `${split.key}=${split.data ?? ''}`);
  if (!ref) return 'no_key';
  const [chat] = await tx.$queryRaw<{ identity_id: string; conversation_id: string }[]>`
    SELECT i.id::text AS identity_id, v.id::text AS conversation_id FROM contact_channel_identities i
    JOIN conversations v ON v.account_id=i.account_id AND v.contact_id=i.contact_id AND v.channel='instagram' AND v.instagram_account_id=i.instagram_account_id
    WHERE i.account_id=${from.accountId}::uuid AND i.instagram_account_id=${from.instagramAccountId}::uuid AND i.external_id=${from.igsid} LIMIT 1`;
  if (!chat) return 'no_chat';
  const at = tappedAt.getTime();
  const queued = await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts,lane_key)
    VALUES(${FLOW_REF_START_JOB},${from.accountId}::uuid,${JSON.stringify({ instagramAccountId: from.instagramAccountId, identityId: chat.identity_id, ref, at })}::jsonb,
      ${refTapId(from.instagramAccountId, chat.identity_id, at)},5,${conversationLaneKey(chat.conversation_id)}) ON CONFLICT(dedupe_key) DO NOTHING`;
  return queued ? null : 'repeated';
}

interface Tap { instagramAccountId: string; identityId: string; ref: string; at: number }

function parseJob({ instagramAccountId, identityId, ref, at }: Record<string, unknown>): Tap {
  if (!isUuid(instagramAccountId) || !isUuid(identityId) || typeof ref !== 'string' || typeof at !== 'number' || !Number.isSafeInteger(at))
    throw new Error('Invalid flow.ref_start contract');
  return { instagramAccountId, identityId, ref, at };
}

interface Chat { conversationId: string; contactId: string; igsid: string }

/** The chat this tap may start a flow in now, or why not. */
async function checkChat(tx: TenantTransaction, accountId: string, tap: Tap): Promise<Chat | string> {
  const at = new Date(tap.at);
  const [row] = await tx.$queryRaw<{ conversation_id: string; contact_id: string; user_id: string; status: string; assigned_agent_id: string | null;
    spam_at: Date | null; bot_paused: boolean; bot_paused_until: Date | null; blocked: boolean; opted_out_at: Date | null; instagram_opted_out_at: Date | null;
    igsid: string; fresh: boolean; started: boolean; running: boolean; handling: boolean }[]>`
    SELECT v.id::text AS conversation_id, v.contact_id::text AS contact_id, v.user_id::text AS user_id, v.status, v.assigned_agent_id::text AS assigned_agent_id,
      v.spam_at, v.bot_paused, v.bot_paused_until, c.blocked_at IS NOT NULL AS blocked, c.opted_out_at, c.instagram_opted_out_at, i.external_id AS igsid,
      ${at}::timestamptz BETWEEN now() - make_interval(mins => ${FRESH_MINUTES}::int) AND now() + make_interval(secs => ${CLOCK_SECONDS}::int) AS fresh,
      EXISTS(SELECT 1 FROM flow_runs r JOIN flow_run_events e ON e.account_id=r.account_id AND e.flow_run_id=r.id AND e.event_type='started'
        WHERE r.account_id=v.account_id AND r.contact_id=v.contact_id AND r.conversation_id=v.id
          AND e.payload->>'meta_message_id'=${refTapId(tap.instagramAccountId, tap.identityId, tap.at)}) AS started,
      EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=v.account_id AND r.contact_id=v.contact_id AND r.conversation_id=v.id
        AND r.status='active' AND r.run_kind<>'event') AS running,
      EXISTS(SELECT 1 FROM jobs j WHERE j.tenant_id=v.account_id AND j.type='inbound.actions' AND j.status IN ('pending','running')
        AND j.payload->>'conversationId'=v.id::text) AS handling
    FROM contact_channel_identities i
    JOIN conversations v ON v.account_id=i.account_id AND v.contact_id=i.contact_id AND v.channel='instagram' AND v.instagram_account_id=i.instagram_account_id
    JOIN contacts c ON c.account_id=v.account_id AND c.id=v.contact_id
    WHERE i.account_id=${accountId}::uuid AND i.id=${tap.identityId}::uuid AND i.instagram_account_id=${tap.instagramAccountId}::uuid LIMIT 1`;
  if (!row) return 'unknown_person';
  const { conversation_id: conversationId, contact_id: contactId } = row;
  if (row.started) return 'already_started';
  if (!row.fresh) return 'too_old';
  if (row.blocked) return 'contact_blocked';
  // Any opt-out counts, whatever its strength is.
  if (!subscribedOn('instagram', row)) return 'contact_opted_out';
  // Nothing ran yet, so it waits its turn; after 30 minutes it is too old.
  if (row.handling) throw new JobHeldError(new Date(Date.now() + LOOK_AGAIN_MS));
  if (row.running) return 'flow_running';
  if (pauseActive(row)) return 'bot_paused';
  if (row.spam_at && spamProtectionEnabled()) return 'chat_in_spam';
  if (await chatDeletePending(tx, accountId, [conversationId])) return 'chat_cleared';
  if (await suspensionReason(tx, accountId)) return 'workspace_suspended';
  if ((await getEntitlements(tx, accountId)).features.instagram !== true) return 'plan';
  // A rule that keeps this person's closed chat closed counts as for a message without words.
  if (await silenceFor(tx, { accountId, userId: row.user_id, contactId, conversationId, metaMessageId: '', contentType: 'text', contentText: null, mediaUrl: null,
    mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: at, wasContactCreated: false, wasConversationCreated: false },
  { ...row, channel: 'instagram' }) === 'ignored') return 'ignored';
  try {
    await loadInstagramTarget(tx, accountId, conversationId);
  } catch (error) {
    if (error instanceof InstagramError) return 'not_connected';
    throw error;
  }
  return { conversationId, contactId, igsid: row.igsid };
}

/** A stop word whose job failed, so that the opt-out may not be recorded, unless a START sent after it was (consent-order.ts). */
async function failedStop(accountId: string, { conversationId, contactId }: Chat): Promise<boolean> {
  const stops = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const failed = await tx.$queryRaw<{ text: string; message_id: string | null }[]>`SELECT payload->>'contentText' AS text, payload->>'messageId' AS message_id FROM jobs
      WHERE tenant_id=${accountId}::uuid AND type='inbound.actions' AND status='failed' AND payload->>'conversationId'=${conversationId} AND payload->>'contentText' IS NOT NULL`;
    if (!failed.length) return [];
    const custom = customKeywords(await readConsentSettings(tx, accountId));
    return failed.filter(({ text }) => consentKeyword(text, custom) === 'opt_out');
  }, getWorkerPrisma());
  for (const { message_id: messageId } of stops)
    if (!isUuid(messageId) || !(await stopOvertaken({ accountId, contactId, messageId }, 'instagram', false))) return true;
  return false;
}

/**
 * Whether a message of this person waits in a webhook delivery that is not stored yet: it may be a STOP. Only their own messages
 * count, so a delivery that keeps failing holds nobody else, and the 30 minutes end it for them. Deliveries belong to no workspace,
 * so this is outside withTenant like their job; it answers yes or no. No index serves it: measured as a sequential scan of jobs,
 * 20 ms with 25,000 of them, once for each start that passed every other check.
 */
async function messageArriving(igsid: string): Promise<boolean> {
  const rows = await getWorkerPrisma().$queryRaw<unknown[]>`SELECT 1 FROM jobs j JOIN webhook_receipts r ON r.id=(j.payload->>'receiptId')::uuid
    WHERE j.status IN ('pending','running') AND j.type=${INSTAGRAM_WEBHOOK_JOB} AND j.run_at < now() + make_interval(mins => ${FRESH_MINUTES}::int)
      AND jsonb_path_exists(r.payload, '$.entry[*].messaging[*] ? (@.sender.id == $id && exists(@.message))', ${JSON.stringify({ id: igsid })}::jsonb) LIMIT 1`;
  return rows.length > 0;
}

/** The live flows that listen for this link on this account, best first (the workspace's own order, then the oldest), each once. */
async function flowsFor(accountId: string, tap: Tap): Promise<{ flow: EffectiveFlow; vars: Record<string, string> }[]> {
  const { data, error } = await databaseAdmin().from('flows').select('*').eq('account_id', accountId).eq('status', 'active').order('created_at', { ascending: true });
  if (error) throw new Error('Ref link flow lookup failed');
  const live = ((data ?? []) as FlowRow[]).filter((flow) => flow.status === 'active' && flow.published_version_id);
  if (!live.length) return [];
  const { flowListensOnConversation } = await import('./engine/run');
  const versions = await loadPublishedVersions(accountId, live.map((flow) => flow.published_version_id as string));
  const facts = instagramFactsFrom({ ig: { referral: { ref: tap.ref } } });
  const place = placeIn((await flowSettingsForEngine(accountId)).flowOrder);
  const matches = live.flatMap((row) => {
    const version = versions.get(row.published_version_id as string);
    if (version?.flow_id !== row.id) return [];
    const flow = effectiveFlow(row, version);
    if (!flowListensOnConversation(flow, { channel: 'instagram', whatsappConfigId: null })) return [];
    for (const trigger of effectiveTriggers(flow)) {
      const vars = trigger.trigger_type === 'ig_ref'
        ? refTriggerMatch(facts, trigger.config as IgRefTriggerConfig, tap.instagramAccountId, instagramRefExtrasEnabled()) : null;
      if (vars) return [{ flow, vars, trigger_type: 'ig_ref' as const, created_at: flow.created_at, status: flow.status }];
    }
    return [];
  });
  return byPrecedence(matches, (match) => place(match.flow.id));
}

async function startFromTap(accountId: string, tap: Tap): Promise<string> {
  const inWorkspace = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const flows = await flowsFor(accountId, tap);
  const readChat = () => inWorkspace((tx) => checkChat(tx, accountId, tap));
  const before = await readChat();
  if (typeof before === 'string') return before;
  if (await messageArriving(before.igsid)) throw new JobHeldError(new Date(Date.now() + LOOK_AGAIN_MS));
  // Read again, and this answer counts: a delivery with a STOP that another slot finished meanwhile shows only in the chat now.
  // Last, so that as little time as possible passes before the start.
  const chat = await readChat();
  if (typeof chat === 'string') return chat;
  if (await failedStop(accountId, chat)) return 'contact_opted_out';
  const { startFlowById } = await import('./engine');
  for (const { flow, vars } of flows) {
    // Counted from the tap, not from now: a second tap that had to wait does not send again, nor does a late one after a newer start.
    const recent = await inWorkspace((tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM flow_runs WHERE account_id=${accountId}::uuid AND flow_id=${flow.id}::uuid
      AND contact_id=${chat.contactId}::uuid AND conversation_id=${chat.conversationId}::uuid AND started_at > ${new Date(tap.at)}::timestamptz - make_interval(secs => ${REPEAT_SECONDS}::int) LIMIT 1`);
    if (recent.length) return 'just_started';
    const { outcome } = await startFlowById({ accountId, userId: flow.user_id, conversationId: chat.conversationId, contactId: chat.contactId, flowId: flow.id, entryLimit: true, vars,
      // No customer text; the id is what a repeated job and the window check look for.
      message: { kind: 'text', text: '', meta_message_id: refTapId(tap.instagramAccountId, tap.identityId, tap.at) } });
    // A flow its entry limit holds back counts as not matching, as for a message.
    if (outcome !== 'held') return outcome;
  }
  return flows.length ? 'held' : 'no_flow';
}

/** The `flow.ref_start` job. A start that is not possible ends quietly; its code is in the log. */
export async function handleFlowRefStart(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const tap = parseJob(payload);
  const outcome = instagramConfig() && instagramRefReturningEnabled() ? await startFromTap(accountId, tap) : 'switched_off';
  console.info('[ref start] done', { identityId: tap.identityId, outcome });
}
