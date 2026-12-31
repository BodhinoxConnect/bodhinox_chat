/**
 * Notification emit points for inbox, campaign and template events. Each one
 * goes through createNotification, so member preferences (in-app and email
 * digest) and dedupe keys apply the same way everywhere.
 *
 * Titles never carry customer message content: they are written here from
 * fixed text plus names a workspace member chose (campaign, template). The
 * email digest sends titles and links only.
 */
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { agentVisibilitySql, conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { PHONE_LIKE } from '@/lib/inbox/masking-apply';
import { CHAT_ALERT_EVENTS, createNotification, MAX_NOTIFICATION_RECIPIENTS, type CreateNotificationResult } from '@/lib/inbox/notify';
import { notifyAllChatsEnabled } from './all-chats';

/** One "a customer wrote" alert (any of CHAT_ALERT_EVENTS) per member and conversation in this window. */
export const ASSIGNED_MESSAGE_DEBOUNCE_MINUTES = 5;
export { CHAT_ALERT_EVENTS };
/** At most this many new_message_any and new_lead alerts together per member in an hour. */
export const INBOUND_ALERT_HOURLY_CAP = 30;
export const NEW_MESSAGE_ANY_TITLE = 'New message in a chat';
export const NEW_LEAD_TITLE = 'A new lead wrote in';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMPTY: CreateNotificationResult = { inApp: [], emailQueued: [] };

/** Inbox link for a conversation (the inbox opens it from ?c=). */
export const conversationLink = (conversationId: string) => `/inbox?c=${conversationId}`;

/** The dedupe prefix shared by every alert about one conversation. */
export const assignedMessageKeyPrefix = (conversationId: string) => `assigned-message:${conversationId}:`;

/**
 * Which of these members were told, in the last few minutes, that a customer wrote in this chat. Looks at
 * the in-app row and the email and push entries, so it also holds for a member with in-app turned off.
 */
export async function chatAlertedRecently(
  tx: TenantTransaction,
  accountId: string,
  userIds: string[],
  conversationId: string,
): Promise<Set<string>> {
  if (!userIds.length) return new Set();
  const events = [...CHAT_ALERT_EVENTS];
  const rows = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT u.id::text AS user_id FROM unnest(${userIds}::uuid[]) AS u(id)
    WHERE EXISTS (SELECT 1 FROM notifications n
        WHERE n.account_id=${accountId}::uuid AND n.user_id=u.id AND n.type=ANY(${events}::text[])
          AND n.conversation_id=${conversationId}::uuid
          AND n.created_at > now() - make_interval(mins => ${ASSIGNED_MESSAGE_DEBOUNCE_MINUTES}))
      OR EXISTS (SELECT 1 FROM notification_email_queue e
        WHERE e.account_id=${accountId}::uuid AND e.user_id=u.id AND e.event=ANY(${events}::text[])
          AND e.link=${conversationLink(conversationId)}
          AND e.created_at > now() - make_interval(mins => ${ASSIGNED_MESSAGE_DEBOUNCE_MINUTES}))
      OR EXISTS (SELECT 1 FROM notification_push_queue q
        WHERE q.account_id=${accountId}::uuid AND q.user_id=u.id AND q.event=ANY(${events}::text[])
          AND q.conversation_id=${conversationId}::uuid
          AND q.created_at > now() - make_interval(mins => ${ASSIGNED_MESSAGE_DEBOUNCE_MINUTES}))`;
  return new Set(rows.map((row) => row.user_id));
}

/**
 * Tell the conversation's assignee that the customer wrote, at most once per
 * ASSIGNED_MESSAGE_DEBOUNCE_MINUTES. Call it inside the transaction that
 * inserted the inbound message, after the conversation row is locked, so
 * concurrent messages for one conversation are serialised and a rollback
 * drops the alert with the message. The debounce is chatAlertedRecently.
 */
export async function notifyAssignedMessage(
  tx: TenantTransaction,
  input: { accountId: string; conversationId: string; contactId: string; messageId: string },
): Promise<CreateNotificationResult> {
  const rows = await tx.$queryRaw<{ assignee: string | null }[]>`
    SELECT assigned_agent_id::text AS assignee FROM conversations
    WHERE account_id=${input.accountId}::uuid AND id=${input.conversationId}::uuid`;
  const assignee = rows[0]?.assignee;
  if (!assignee) return EMPTY;
  if ((await chatAlertedRecently(tx, input.accountId, [assignee], input.conversationId)).has(assignee)) return EMPTY;
  return createNotification(tx, {
    accountId: input.accountId,
    userIds: [assignee],
    event: 'assigned_message',
    title: 'New message in a conversation assigned to you',
    link: conversationLink(input.conversationId),
    dedupeKey: `${assignedMessageKeyPrefix(input.conversationId)}${input.messageId}`,
    conversationId: input.conversationId,
    contactId: input.contactId,
  });
}

export interface InboundAlertInput {
  accountId: string;
  conversationId: string;
  contactId: string;
  messageId: string;
  /** The customer's first message in this conversation (from the stored job payload). */
  isFirstInboundMessage: boolean;
}

/**
 * v1.1-l: tell the members who opted in that a customer wrote (new_message_any: the chat is unassigned or
 * theirs) or that a new lead wrote in (new_lead: the contact's first-ever message, in a chat they can see).
 * One alert per member and chat per ASSIGNED_MESSAGE_DEBOUNCE_MINUTES, assigned_message included, a lead
 * alert instead of a message alert, and at most INBOUND_ALERT_HOURLY_CAP an hour. A repeated call for the
 * same message adds nothing (dedupe keys). Neither the message nor the contact's name is stored: the email
 * queue keeps its rows and contact erasure does not reach them. A member this very message got the chat
 * assigned to already has the "assigned" row, so only their email and push are added.
 */
export async function notifyInboundAlertsTx(tx: TenantTransaction, input: InboundAlertInput): Promise<CreateNotificationResult> {
  const { accountId, conversationId, contactId, messageId } = input;
  if (!notifyAllChatsEnabled() || ![accountId, conversationId, contactId, messageId].every((id) => UUID.test(id))) return EMPTY;
  // Stored choices first: with nobody opted in this is the only query. lead_visible is the inbox's rule
  // (agentVisibilitySql) for each member instead of the session's own; the channel is checked below.
  const candidates = await tx.$queryRaw<{ user_id: string; event: string; mine_or_unassigned: boolean; lead_visible: boolean }[]>`
    SELECT m.user_id::text AS user_id, p.event,
      (c.assigned_agent_id IS NULL OR c.assigned_agent_id = m.user_id) AS mine_or_unassigned,
      ${Prisma.raw(agentVisibilitySql('c', 'm.user_id', 'm.role'))} AS lead_visible
    FROM notification_preferences p
    JOIN account_memberships m ON m.account_id = p.account_id AND m.user_id = p.user_id
    JOIN conversations c ON c.account_id = p.account_id AND c.id = ${conversationId}::uuid
    WHERE p.account_id = ${accountId}::uuid AND p.event IN ('new_message_any','new_lead')
      AND (p.in_app OR p.email OR p.push)
      AND member_channel_allows(c.account_id, m.user_id, m.role, c.channel, c.whatsapp_config_id, c.instagram_account_id, c.messenger_page_id)
    ORDER BY (m.role NOT IN ('owner','admin')), m.user_id, p.event
    LIMIT 400`;
  if (!candidates.length) return EMPTY;
  // One workspace's alerts are counted one at a time, so the hourly cap holds across concurrent chats.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`inbound-alerts:${accountId}`}, 0))`;
  // The payload's flag is per conversation: a contact who already wrote in another one is not a new lead.
  const isLead = input.isFirstInboundMessage && !(await tx.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM conversations c2 JOIN messages msg ON msg.account_id = c2.account_id AND msg.conversation_id = c2.id
    WHERE c2.account_id = ${accountId}::uuid AND c2.contact_id = ${contactId}::uuid AND c2.id <> ${conversationId}::uuid
      AND msg.sender_type = 'customer' LIMIT 1`).length;
  const ids = [...new Set(candidates.map((row) => row.user_id))];
  const recent = await chatAlertedRecently(tx, accountId, ids, conversationId);
  const counts = await tx.$queryRaw<{ user_id: string; used: number }[]>`
    SELECT u.id::text AS user_id, GREATEST(
      (SELECT count(*) FROM notifications n WHERE n.account_id=${accountId}::uuid AND n.user_id=u.id
        AND n.type IN ('new_message_any','new_lead') AND n.created_at > now() - interval '1 hour'),
      (SELECT count(*) FROM notification_email_queue e WHERE e.account_id=${accountId}::uuid AND e.user_id=u.id
        AND e.event IN ('new_message_any','new_lead') AND e.created_at > now() - interval '1 hour'),
      (SELECT count(*) FROM notification_push_queue q WHERE q.account_id=${accountId}::uuid AND q.user_id=u.id
        AND q.event IN ('new_message_any','new_lead') AND q.created_at > now() - interval '1 hour'))::int AS used
    FROM unnest(${ids}::uuid[]) AS u(id)`;
  const capped = new Set(counts.filter((row) => row.used >= INBOUND_ALERT_HOURLY_CAP).map((row) => row.user_id));
  const open = candidates.filter((row) => !recent.has(row.user_id) && !capped.has(row.user_id));
  const leads = isLead
    ? open.filter((row) => row.event === 'new_lead' && row.lead_visible).map((row) => row.user_id).slice(0, MAX_NOTIFICATION_RECIPIENTS)
    : [];
  const others = open.filter((row) => row.event === 'new_message_any' && row.mine_or_unassigned && !leads.includes(row.user_id))
    .map((row) => row.user_id).slice(0, MAX_NOTIFICATION_RECIPIENTS);
  if (!leads.length && !others.length) return EMPTY;
  const assigned = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT DISTINCT n.user_id::text AS user_id FROM notifications n
    JOIN messages msg ON msg.account_id = n.account_id AND msg.id = ${messageId}::uuid
    WHERE n.account_id = ${accountId}::uuid AND n.user_id = ANY(${[...leads, ...others]}::uuid[])
      AND n.type = 'conversation_assigned' AND n.conversation_id = ${conversationId}::uuid AND n.created_at >= msg.created_at`;
  const shared = { accountId, link: conversationLink(conversationId), conversationId, contactId, body: null,
    skipInAppUserIds: assigned.map((row) => row.user_id) };
  const lead = leads.length ? await createNotification(tx, { ...shared, userIds: leads, event: 'new_lead',
    title: NEW_LEAD_TITLE, dedupeKey: `new-lead:${contactId}` }) : EMPTY;
  const message = others.length ? await createNotification(tx, { ...shared, userIds: others, event: 'new_message_any',
    title: NEW_MESSAGE_ANY_TITLE, dedupeKey: `new-message-any:${conversationId}:${messageId}` }) : EMPTY;
  return { inApp: [...lead.inApp, ...message.inApp], emailQueued: [...lead.emailQueued, ...message.emailQueued] };
}

/**
 * notifyInboundAlertsTx from the inbound.actions job, in its own transaction. Never throws: a lost alert must
 * not fail or repeat the job. Opens no transaction while the switch is off.
 */
export async function notifyInboundAlerts(input: InboundAlertInput): Promise<CreateNotificationResult> {
  if (!notifyAllChatsEnabled()) return EMPTY;
  try {
    return await withTenant({ accountId: input.accountId, role: 'owner' }, (tx) => notifyInboundAlertsTx(tx, input), getWorkerPrisma());
  } catch {
    console.error('[notifications] inbound alert failed', { accountId: input.accountId, conversationId: input.conversationId });
    return EMPTY;
  }
}

export const HOT_LEAD_TITLE = 'A lead is hot';

/**
 * v3.4-a: tell the team that a contact's lead score reached the hot line: the chat's assignee, or, with nobody assigned, the owners, admins
 * and agents who can see the chat (agent visibility, channel access and custom role, checked for each of them). Fixed text: no name, number,
 * score or message. The caller (ai/assess/hot-lead.ts) decides whether it is time; the dedupe key makes a repeated call a no-op.
 */
export async function notifyHotLeadTx(tx: TenantTransaction,
  input: { accountId: string; conversationId: string; contactId: string; assessmentId: string }): Promise<CreateNotificationResult> {
  const { accountId, conversationId, contactId, assessmentId } = input;
  // Owners and admins first, so they are never the ones cut by the recipient cap.
  const members = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT m.user_id::text AS user_id FROM conversations c
    JOIN account_memberships m ON m.account_id = c.account_id AND m.role IN ('owner','admin','agent')
    WHERE c.account_id = ${accountId}::uuid AND c.id = ${conversationId}::uuid
      AND (c.assigned_agent_id IS NULL OR c.assigned_agent_id = m.user_id)
      AND ${Prisma.raw(conversationVisibleSql('c', 'm.user_id', 'm.role'))}
    ORDER BY (m.role = 'agent'), m.user_id LIMIT ${MAX_NOTIFICATION_RECIPIENTS}`;
  if (!members.length) return EMPTY;
  return createNotification(tx, {
    accountId, userIds: members.map((row) => row.user_id), event: 'hot_lead', title: HOT_LEAD_TITLE,
    link: conversationLink(conversationId), dedupeKey: `hot-lead:${assessmentId}`, conversationId, contactId,
  });
}

/** Owners and admins of the workspace, for workspace-level alerts. */
export async function workspaceAdmins(tx: TenantTransaction, accountId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id::text AS user_id FROM account_memberships
    WHERE account_id=${accountId}::uuid AND role IN ('owner','admin') ORDER BY user_id LIMIT 200`;
  return rows.map((row) => row.user_id);
}

export interface FinishedCampaign {
  id: string;
  account_id: string;
  name?: unknown;
  status?: unknown;
  sent_count?: unknown;
  failed_count?: unknown;
  total_recipients?: unknown;
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** Stored text for a finished campaign. The name is the member-chosen campaign name. */
export function describeFinishedCampaign(row: FinishedCampaign): { title: string; body: string } {
  const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 120) : 'Your campaign';
  const failed = row.status === 'failed';
  return {
    title: failed ? `Campaign "${name}" failed` : `Campaign "${name}" finished`,
    body: `${count(row.sent_count)} sent, ${count(row.failed_count)} failed of ${count(row.total_recipients)} recipients.`,
  };
}

/** Who hears about a campaign: its creator, or the owners and admins once the creator left the workspace. */
async function campaignAudience(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<string[]> {
  const creator = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT m.user_id::text AS user_id FROM broadcasts b
    JOIN account_memberships m ON m.account_id=b.account_id AND m.user_id=b.user_id
    WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid`;
  return creator.length ? [creator[0].user_id] : workspaceAdmins(tx, accountId);
}

/**
 * Alert the campaign's creator (or, if they left the workspace, its owners
 * and admins) that a broadcast finished. Called by the worker once per
 * terminal transition; the dedupe key keeps a replay from alerting twice.
 * Never throws: the campaign status has already committed, and a lost alert
 * must not fail the delivery job.
 */
export async function notifyCampaignFinished(row: FinishedCampaign): Promise<CreateNotificationResult> {
  if (!UUID.test(row.id) || !UUID.test(row.account_id)) return EMPTY;
  try {
    return await withTenant({ accountId: row.account_id, role: 'owner' }, async (tx) => {
      const userIds = await campaignAudience(tx, row.account_id, row.id);
      const { title, body } = describeFinishedCampaign(row);
      return createNotification(tx, {
        accountId: row.account_id,
        userIds,
        event: 'campaign_finished',
        title,
        body,
        link: `/broadcasts/${row.id}`,
        dedupeKey: `campaign-finished:${row.id}:${row.status === 'failed' ? 'failed' : 'sent'}`,
      });
    }, getWorkerPrisma());
  } catch {
    console.error('[notifications] campaign finished alert failed', { broadcastId: row.id });
    return EMPTY;
  }
}

/**
 * Ask the campaign's creator (else owners and admins) to choose the version of an A/B campaign whose sample could not
 * decide it (v1.4-m). Uses the campaign alert setting; one alert per campaign. Never throws.
 */
export async function notifyAbChoiceNeeded(accountId: string, broadcastId: string): Promise<CreateNotificationResult> {
  if (!UUID.test(accountId) || !UUID.test(broadcastId)) return EMPTY;
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const [campaign] = await tx.$queryRaw<{ name: string | null }[]>`
        SELECT name FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
      if (!campaign) return EMPTY;
      const name = campaign.name?.trim().slice(0, 120) || 'Your campaign';
      return createNotification(tx, {
        accountId,
        userIds: await campaignAudience(tx, accountId, broadcastId),
        event: 'campaign_finished',
        title: `Campaign "${name}" needs your choice`,
        body: 'The A/B test could not pick a version by itself. Choose the version the held back people get.',
        link: `/broadcasts/${broadcastId}`,
        dedupeKey: `campaign-ab-choice:${broadcastId}`,
      });
    }, getWorkerPrisma());
  } catch {
    console.error('[notifications] A/B choice alert failed', { broadcastId });
    return EMPTY;
  }
}

/**
 * Alert owners and admins that Meta rejected a template. The dedupe key is
 * bound to the first REJECTED history event of the current rejection, so a
 * replayed webhook or a later quality event adds nothing, while a rejection
 * after a resubmission alerts again. Never throws, like the template webhook.
 */
export async function notifyTemplateRejected(row: {
  id?: unknown;
  account_id?: unknown;
  name?: unknown;
  status?: unknown;
  rejection_reason?: unknown;
}): Promise<CreateNotificationResult> {
  if (row.status !== 'REJECTED' || typeof row.id !== 'string' || typeof row.account_id !== 'string') return EMPTY;
  if (!UUID.test(row.id) || !UUID.test(row.account_id)) return EMPTY;
  const accountId = row.account_id;
  const templateId = row.id;
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const run = await tx.$queryRaw<{ id: string }[]>`
        SELECT e.id::text AS id FROM template_status_events e
        WHERE e.account_id=${accountId}::uuid AND e.template_id=${templateId}::uuid AND e.status='REJECTED'
          AND e.created_at > COALESCE((SELECT max(o.created_at) FROM template_status_events o
            WHERE o.account_id=${accountId}::uuid AND o.template_id=${templateId}::uuid AND o.status<>'REJECTED'), '-infinity')
        ORDER BY e.created_at, e.id LIMIT 1`;
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 120) : 'A message template';
      const reason = typeof row.rejection_reason === 'string' ? row.rejection_reason.trim() : '';
      return createNotification(tx, {
        accountId,
        userIds: await workspaceAdmins(tx, accountId),
        event: 'template_rejected',
        title: `Template "${name}" was rejected`,
        body: reason ? `Meta's reason: ${reason}` : 'Review the template and resubmit it.',
        link: '/templates',
        dedupeKey: `template-rejected:${templateId}:${run[0]?.id ?? 'unrecorded'}`,
      });
    }, getWorkerPrisma());
  } catch {
    console.error('[notifications] template rejected alert failed', { templateId });
    return EMPTY;
  }
}

/**
 * Meta recategorised a template (template_category_update webhook): an advance
 * notice (effectiveAt, nothing changed yet) or a completed change. Owners and
 * admins hear once per template, change and Meta event (the template alerts
 * preference). Never throws.
 */
export async function notifyTemplateCategory(
  row: { id?: unknown; account_id?: unknown; name?: unknown },
  change: { from: string | null; to: string; effectiveAt: Date | null; eventKey: string },
): Promise<CreateNotificationResult> {
  if (typeof row.id !== 'string' || typeof row.account_id !== 'string') return EMPTY;
  if (!UUID.test(row.id) || !UUID.test(row.account_id)) return EMPTY;
  const accountId = row.account_id;
  const templateId = row.id;
  const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 120) : 'A message template';
  const pending = change.effectiveAt !== null;
  const from = change.from ? ` from ${change.from}` : '';
  try {
    return await withTenant({ accountId, role: 'owner' }, async (tx) => createNotification(tx, {
      accountId,
      userIds: await workspaceAdmins(tx, accountId),
      event: 'template_rejected',
      title: pending ? `Meta will change the category of template "${name}"` : `Meta changed the category of template "${name}"`,
      body: pending
        ? `It moves${from} to ${change.to} on ${change.effectiveAt!.toISOString().slice(0, 10)}. Messages are priced by category; edit the template before then if that category is wrong.`
        : `It moved${from} to ${change.to}. Messages are priced by category.`,
      link: '/templates',
      dedupeKey: `template-category:${templateId}:${pending ? 'pending' : 'changed'}:${change.to}:${change.eventKey}`.slice(0, 200),
    }), getWorkerPrisma());
  } catch {
    console.error('[notifications] template category alert failed', { templateId });
    return EMPTY;
  }
}

export type AutomationNoticeAudience = 'assignee' | 'admins';

export interface AutomationNoticeInput {
  accountId: string;
  automationId: string;
  audience: AutomationNoticeAudience;
  /** The notice text, already filled from the automation and contact names only (no message content). */
  title: string;
  conversationId?: string | null;
  contactId?: string | null;
  /** Stable per run and step, so a retried step adds nothing. */
  dedupeKey: string;
}

/**
 * The automation step notify_team: an in-app notice to the conversation's
 * assignee or to the workspace's owners and admins, as type automation_notice.
 * Recipients must be current members. It goes through createNotification,
 * so each member's automation_notice preference decides in-app and email
 * digest, and the dedupe key makes a retried step a no-op. Returns the members
 * notified (in-app or email). Runs on the worker connection.
 */
export async function notifyAutomationNotice(input: AutomationNoticeInput): Promise<string[]> {
  if (!UUID.test(input.accountId) || !UUID.test(input.automationId)) throw new Error('Invalid automation notice');
  const conversationId = input.conversationId && UUID.test(input.conversationId) ? input.conversationId : null;
  const contactId = input.contactId && UUID.test(input.contactId) ? input.contactId : null;
  const title = input.title.trim().slice(0, 200);
  if (!title || !input.dedupeKey || input.dedupeKey.length > 200) throw new Error('Invalid automation notice');
  return withTenant({ accountId: input.accountId, role: 'owner' }, async (tx) => {
    let userIds: string[];
    if (input.audience === 'assignee') {
      if (!conversationId) return [];
      const rows = await tx.$queryRaw<{ assignee: string | null }[]>`
        SELECT assigned_agent_id::text AS assignee FROM conversations
        WHERE account_id=${input.accountId}::uuid AND id=${conversationId}::uuid`;
      userIds = rows[0]?.assignee ? [rows[0].assignee] : [];
    } else {
      userIds = await workspaceAdmins(tx, input.accountId);
    }
    if (!userIds.length) return [];
    const link = conversationId ? conversationLink(conversationId) : `/automations/${input.automationId}/edit`;
    const result = await createNotification(tx, {
      accountId: input.accountId, userIds, event: 'automation_notice', title, link,
      dedupeKey: input.dedupeKey, conversationId, contactId,
    });
    return [...new Set([...result.inApp, ...result.emailQueued])];
  }, getWorkerPrisma());
}

/**
 * An Ads alert to the workspace's owners and admins (an ad rejected by Meta, or
 * an ad rule acting). Ads alerts reuse the automation_notice preference, so
 * members turn them off with automation notices. Runs inside the caller's
 * worker transaction, so it commits with the change that caused it; the dedupe
 * key makes a repeated run a no-op.
 */
export async function notifyAdsAlert(tx: TenantTransaction, accountId: string,
  input: { title: string; body?: string | null; dedupeKey: string }): Promise<CreateNotificationResult> {
  const title = input.title.trim().slice(0, 200);
  if (!UUID.test(accountId) || !title || !input.dedupeKey || input.dedupeKey.length > 200) return EMPTY;
  const userIds = await workspaceAdmins(tx, accountId);
  if (!userIds.length) return EMPTY;
  return createNotification(tx, {
    accountId, userIds, event: 'automation_notice', title, body: input.body?.slice(0, 500) ?? null, link: '/ads', dedupeKey: input.dedupeKey,
  });
}

/** At most this many ad lead alerts in a workspace in an hour; the Leads tab still lists every lead. */
export const AD_LEAD_ALERT_HOURLY_CAP = 30;

/**
 * Tell the owners and admins that a Meta lead form was filled in, once per lead (same setting as notifyAdsAlert).
 * Runs in the transaction that stores the answers, so the two commit together. The text names the ad only, never
 * the person: the email digest sends titles, and erasing a lead does not reach stored alerts.
 */
export async function notifyNewAdLead(tx: TenantTransaction, accountId: string,
  lead: { leadgenId: string; adName: string | null }): Promise<CreateNotificationResult> {
  if (!UUID.test(accountId) || !/^\d{1,32}$/.test(lead.leadgenId)) return EMPTY;
  const userIds = await workspaceAdmins(tx, accountId);
  if (!userIds.length) return EMPTY;
  // Counted over all three channels: a member may have in-app off and email or push on.
  const [recent] = await tx.$queryRaw<{ used: number }[]>`
    SELECT count(DISTINCT dedupe_key)::int AS used FROM (
      SELECT dedupe_key FROM notifications
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE 'ad-lead:%' AND created_at > now() - interval '1 hour'
      UNION ALL SELECT dedupe_key FROM notification_email_queue
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE 'ad-lead:%' AND created_at > now() - interval '1 hour'
      UNION ALL SELECT dedupe_key FROM notification_push_queue
        WHERE account_id=${accountId}::uuid AND user_id=ANY(${userIds}::uuid[]) AND dedupe_key LIKE 'ad-lead:%' AND created_at > now() - interval '1 hour') sent`;
  if ((recent?.used ?? 0) >= AD_LEAD_ALERT_HOURLY_CAP) return EMPTY;
  const ad = lead.adName?.trim().slice(0, 120);
  return createNotification(tx, {
    accountId, userIds, event: 'automation_notice',
    title: ad ? `New lead from the ad "${ad}"` : 'New lead from your lead form',
    body: 'Open Leads to see the answers.',
    link: '/ads?tab=leads',
    dedupeKey: `ad-lead:${lead.leadgenId}`,
  });
}

type HandoffContact = { name: string | null; phone: string | null; wa_username: string | null; wa_user_id: string | null };

const digits = (value: string) => value.replace(/\D/g, '');

/**
 * The contact's real name, or null. A WhatsApp contact without a profile name
 * is stored with name = its username, phone or WhatsApp user id
 * (identityDisplayName), so a name that looks like a number or equals one of
 * those identifiers is never used: the body must not carry a phone number.
 */
export function handoffBodyName(contact: HandoffContact): string | null {
  const name = contact.name?.trim() ?? '';
  if (!name || PHONE_LIKE.test(name)) return null;
  const lower = name.toLowerCase();
  for (const id of [contact.wa_username, contact.wa_user_id]) {
    if (id && id.trim().replace(/^@/, '').toLowerCase() === lower.replace(/^@/, '')) return null;
  }
  const phoneDigits = contact.phone ? digits(contact.phone) : '';
  if (phoneDigits && digits(name) === phoneDigits) return null;
  return name.slice(0, 120);
}

export const HANDOFF_ALERT_TITLE = 'A chat is waiting for a person';
export const HANDOFF_REMINDER_TITLE = 'A chat is still waiting for a person';

/**
 * Tell the team that the AI handed a chat over and nobody is assigned
 * (v1.1-d, src/lib/inbox/handoff-reminder.ts). Owners, admins and agents are
 * told (viewers are not); passing the conversation makes createNotification
 * drop agents whose channel list excludes the chat's channel. The title is fixed
 * text and the body is the contact's real name only (handoffBodyName): null when
 * the contact has no name or its name is its phone, username or WhatsApp id,
 * never the phone number or message text. The dedupe key is per handoff
 * (its ai_handoff_at in ms), so a repeated call is a no-op.
 */
export async function notifyHandoffUnassigned(
  tx: TenantTransaction,
  input: { accountId: string; conversationId: string; contactId: string; handoffAt: string; reminder: boolean },
): Promise<CreateNotificationResult> {
  const ms = Date.parse(input.handoffAt);
  if (!UUID.test(input.accountId) || !UUID.test(input.conversationId) || !UUID.test(input.contactId) || !Number.isFinite(ms)) return EMPTY;
  // Owners and admins first, so they are never the ones cut by the recipient cap.
  const members = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id::text AS user_id FROM account_memberships
    WHERE account_id=${input.accountId}::uuid AND role IN ('owner','admin','agent')
    ORDER BY (role='agent'), user_id LIMIT 200`;
  if (!members.length) return EMPTY;
  const contacts = await tx.$queryRaw<HandoffContact[]>`
    SELECT name, phone, wa_username, wa_user_id FROM contacts WHERE account_id=${input.accountId}::uuid AND id=${input.contactId}::uuid`;
  const body = contacts[0] ? handoffBodyName(contacts[0]) : null;
  return createNotification(tx, {
    accountId: input.accountId,
    userIds: members.map((row) => row.user_id),
    event: 'handoff_unassigned',
    title: input.reminder ? HANDOFF_REMINDER_TITLE : HANDOFF_ALERT_TITLE,
    body,
    link: conversationLink(input.conversationId),
    dedupeKey: `${input.reminder ? 'handoff-reminder' : 'handoff-unassigned'}:${input.conversationId}:${ms}`,
    conversationId: input.conversationId,
    contactId: input.contactId,
  });
}

/**
 * Tell a ticket's people that it is due soon or overdue (v2.2-e, src/lib/customer-tickets/due.ts), through the task reminder
 * setting. Fixed text: no number, subject, contact or chat. The caller passes only members who can see the ticket. The
 * dedupe key carries the ticket's last change, not its due time: a due date moved away and back to a time that was already
 * alerted must alert again (as task reminders do). A repeated call for the same change is a no-op.
 */
export async function notifyTicketDue(
  tx: TenantTransaction,
  accountId: string,
  input: { ticketId: string; userIds: string[]; kind: 'due_soon' | 'overdue'; updatedAt: Date },
): Promise<CreateNotificationResult> {
  if (!input.userIds.length) return EMPTY;
  return createNotification(tx, {
    accountId,
    userIds: input.userIds,
    event: 'task_due',
    title: getT('CustomerTickets.notification')(input.kind === 'overdue' ? 'overdue' : 'dueSoon'),
    link: `/tickets?ticket=${input.ticketId}`,
    dedupeKey: `${input.kind === 'overdue' ? 'ticket-overdue' : 'ticket-due'}:${input.ticketId}:${input.updatedAt.getTime()}`,
  });
}
