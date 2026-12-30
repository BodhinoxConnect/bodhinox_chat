// ============================================================
// Where the AI answers: per WhatsApp number, Instagram account and Facebook Page, whether
// the AI answers there and which agent does (ai_agent_account_bindings).
//
// One shared read (AI → Channels for the workspace, the agent editor for one
// agent) and three admin writes:
//   setAgentAccount  one agent on one account, on or off (agent editor)
//   setAccountAgent  which agent answers one account, or nobody (Channels tab)
//   setAiActive      the master switch, ai_configs.is_active
//
// The workspace switches ai_configs.auto_reply_enabled (WhatsApp) and
// instagram_auto_reply_enabled stay what the worker reads; every write keeps
// them in step with the rows, under a lock on the ai_configs row, so the two
// never disagree and concurrent saves serialise:
//   - turning an account on while its channel is off turns the channel on and
//     switches every other agent and account of that channel off, so only the
//     chosen account starts answering;
//   - turning off the last account that answers turns the channel off.
// An agent turned on for a channel it did not have gains it, and is switched
// off on that channel's other accounts that have no row, so it starts on the
// one account only.
//
// Messenger (v2.3-g) keeps its two choices apart, so the AI never starts there by itself: setMessengerAi alone
// changes the workspace switch (messenger_auto_reply_enabled), and a Page answers only with an agent chosen for it.
//
// Every query runs inside withTenant with an explicit account_id; admins write
// (checked here first, and by row-level security); members read. The audit row
// carries ids only: no number, handle or customer content.
// ============================================================

import { hasMinRole } from '@/lib/auth/roles'
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant'
import { getEntitlements, requireFeature } from '@/lib/billing/entitlements'
import { instagramEnabled } from '@/lib/instagram/config'
import { messengerAutomationEnabled } from '@/lib/messenger/config'
import { webchatAiEnabled } from '@/lib/webchat/config'
import { keyConfigured } from './runtime'
import { AgentError, DEFAULT_AGENT_NAME, ensureDefaultAgent, isAgentId, LEGACY_AGENT_ID, selectAgents, type AgentRow } from './agents'
import {
  BINDING_CHANNELS, type AccountChannel, type AiChannelsView, type BindingAgentView, type BindingChannel, type BindingRow, type ChannelAccountView,
} from './agent-accounts-view'

export interface AccountTarget {
  channel: AccountChannel
  /** whatsapp_config.id, instagram_accounts.id or messenger_pages.id */
  account_id: string
}

const isAdmin = (ctx: TenantContext) => !!ctx.role && hasMinRole(ctx.role, 'admin')

interface ConfigRow {
  provider: string
  is_active: boolean
  auto_reply_enabled: boolean
  instagram_auto_reply_enabled: boolean
  webchat_auto_reply_enabled: boolean
  messenger_auto_reply_enabled: boolean
  has_key: boolean
  key_mode: string
}

async function readConfig(tx: TenantTransaction, accountId: string, lock: boolean): Promise<ConfigRow | null> {
  const rows = lock
    ? await tx.$queryRaw<ConfigRow[]>`SELECT provider, is_active, auto_reply_enabled, instagram_auto_reply_enabled, webchat_auto_reply_enabled,
        messenger_auto_reply_enabled, COALESCE(api_key, '') <> '' AS has_key, key_mode FROM ai_configs WHERE account_id=${accountId}::uuid FOR UPDATE`
    : await tx.$queryRaw<ConfigRow[]>`SELECT provider, is_active, auto_reply_enabled, instagram_auto_reply_enabled, webchat_auto_reply_enabled,
        messenger_auto_reply_enabled, COALESCE(api_key, '') <> '' AS has_key, key_mode FROM ai_configs WHERE account_id=${accountId}::uuid`
  return rows[0] ?? null
}

// Bodhinox AI counts as set up when the platform chat settings exist (the resolver's rule).
const configured = (c: ConfigRow | null) => keyConfigured(c)

/** Every number (default first), Instagram account and, while Messenger may answer by itself, Facebook Page (live first) of the workspace, token-free. */
async function readAccounts(tx: TenantTransaction, accountId: string): Promise<ChannelAccountView[]> {
  // The token is only compared, never selected: a disconnected number has it cleared.
  const numbers = await tx.$queryRaw<{ id: string; display_name: string | null; phone_number_id: string; removed: boolean; attention: boolean }[]>`
    SELECT id::text AS id, display_name, phone_number_id, (status='disconnected' AND access_token='') AS removed,
      (status <> 'connected' OR health_error = 'token') AS attention
    FROM whatsapp_config WHERE account_id=${accountId}::uuid
    ORDER BY is_default DESC, created_at, id LIMIT 50`
  // Token-free columns only (the app role's column grants on instagram_accounts).
  const instagram = await tx.$queryRaw<{ id: string; username: string | null; name: string | null; status: string;
    connection_kind: string | null; facebook_page_id: string | null; last_webhook_at: Date | null }[]>`
    SELECT id::text AS id, username, name, status, connection_kind, facebook_page_id, last_webhook_at
    FROM instagram_accounts WHERE account_id=${accountId}::uuid
    ORDER BY (status='disconnected'), connected_at DESC, id LIMIT 50`
  // Token-free columns only, here too (messenger_pages).
  const pages = messengerAutomationEnabled() ? await tx.$queryRaw<{ id: string; page_name: string | null; page_id: string; status: string }[]>`
    SELECT id::text AS id, page_name, page_id, status FROM messenger_pages WHERE account_id=${accountId}::uuid
    ORDER BY (status='disconnected'), connected_at DESC, id LIMIT 50` : []
  return [
    ...numbers.map((n): ChannelAccountView => ({
      id: n.id, channel: 'whatsapp', name: n.display_name?.trim() || n.phone_number_id,
      detail: n.display_name?.trim() ? n.phone_number_id : null,
      connection: n.removed ? 'disconnected' : n.attention ? 'attention' : 'connected', needs_page: false,
    })),
    ...instagram.map((a): ChannelAccountView => ({
      id: a.id, channel: 'instagram', name: a.username ? `@${a.username}` : a.name?.trim() || 'Instagram',
      detail: a.username && a.name?.trim() ? a.name.trim() : null,
      connection: a.status === 'disconnected' ? 'disconnected' : a.status === 'active' ? 'connected' : 'attention',
      needs_page: a.connection_kind === 'unified' && !a.facebook_page_id && !a.last_webhook_at && a.status === 'active',
    })),
    ...pages.map((p): ChannelAccountView => ({
      id: p.id, channel: 'messenger', name: p.page_name?.trim() || p.page_id, detail: null,
      connection: p.status === 'disconnected' ? 'disconnected' : p.status === 'active' ? 'connected' : 'attention', needs_page: false,
    })),
  ]
}

async function readBindings(tx: TenantTransaction, accountId: string): Promise<BindingRow[]> {
  return tx.$queryRaw<BindingRow[]>`
    SELECT agent_id::text AS agent_id, COALESCE(whatsapp_config_id, instagram_account_id, messenger_page_id)::text AS account_id, enabled
    FROM ai_agent_account_bindings WHERE account_id=${accountId}::uuid AND (channel <> 'messenger' OR ${messengerAutomationEnabled()})`
}

const accountChannels = (): AccountChannel[] => messengerAutomationEnabled() ? [...BINDING_CHANNELS, 'messenger'] : [...BINDING_CHANNELS]

const agentView = (r: AgentRow): BindingAgentView => ({
  id: r.id, name: r.name, enabled: r.enabled, is_default: r.is_default,
  channels: accountChannels().filter((c) => (r.channels ?? []).includes(c)),
})

/** The legacy single agent before any ai_agents row exists: every channel, on. */
const LEGACY: BindingAgentView = { id: LEGACY_AGENT_ID, name: DEFAULT_AGENT_NAME, enabled: true, is_default: true, channels: [...BINDING_CHANNELS] }

async function readView(tx: TenantTransaction, ctx: TenantContext): Promise<AiChannelsView> {
  const accountId = ctx.accountId
  const [config, rows, accounts, bindings, entitlements] = [
    await readConfig(tx, accountId, false), await selectAgents(tx, accountId), await readAccounts(tx, accountId),
    await readBindings(tx, accountId), await getEntitlements(tx, accountId),
  ]
  return {
    can_edit: isAdmin(ctx),
    ai_active: config?.is_active === true,
    configured: await configured(config),
    plan_ai: entitlements.features.ai_assistant === true,
    instagram_available: instagramEnabled() && entitlements.features.instagram === true,
    channel_on: { whatsapp: config?.auto_reply_enabled === true, instagram: config?.instagram_auto_reply_enabled === true },
    agents: rows.length ? rows.map(agentView) : [LEGACY],
    accounts,
    bindings,
    // Only while WEBCHAT_AI_ENABLED is on: off, the response is exactly as before this batch.
    ...(webchatAiEnabled() ? { webchat: { available: webchatAiAvailable(entitlements), on: config?.webchat_auto_reply_enabled === true } } : {}),
    ...(messengerAutomationEnabled() ? { messenger: { available: entitlements.features.messenger === true, on: config?.messenger_auto_reply_enabled === true } } : {}),
  }
}

const webchatAiAvailable = (entitlements: Awaited<ReturnType<typeof getEntitlements>>): boolean =>
  webchatAiEnabled() && entitlements.features.web_chat === true

/** Where the AI answers, for the whole workspace (any member). An admin's first visit creates the default agent. */
export async function getAiChannels(ctx: TenantContext): Promise<AiChannelsView> {
  if (!ctx.role) throw new AgentError('forbidden')
  return withTenant(ctx, async (tx) => {
    if (isAdmin(ctx)) await ensureDefaultAgent(tx, ctx.accountId, ctx.userId ?? null)
    return readView(tx, ctx)
  })
}

// ------------------------------------------------------------ writes

const COLUMN: Record<BindingChannel, 'auto_reply_enabled' | 'instagram_auto_reply_enabled'> = {
  whatsapp: 'auto_reply_enabled', instagram: 'instagram_auto_reply_enabled',
}

async function setColumn(tx: TenantTransaction, accountId: string, channel: BindingChannel, on: boolean): Promise<void> {
  if (channel === 'whatsapp') await tx.$executeRaw`UPDATE ai_configs SET auto_reply_enabled=${on} WHERE account_id=${accountId}::uuid`
  else await tx.$executeRaw`UPDATE ai_configs SET instagram_auto_reply_enabled=${on} WHERE account_id=${accountId}::uuid`
}

/** Writes one choice; `overwrite` false keeps an existing row (fills a default only). */
async function putBinding(tx: TenantTransaction, ctx: TenantContext, agentId: string, account: ChannelAccountView, enabled: boolean, overwrite = true): Promise<void> {
  const { accountId } = ctx
  const by = ctx.userId ?? null
  if (account.channel === 'whatsapp') {
    if (overwrite) await tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, whatsapp_config_id, enabled, created_by)
      VALUES (${accountId}::uuid, ${agentId}::uuid, 'whatsapp', ${account.id}::uuid, ${enabled}, ${by}::uuid)
      ON CONFLICT (account_id, agent_id, whatsapp_config_id) WHERE whatsapp_config_id IS NOT NULL
      DO UPDATE SET enabled=EXCLUDED.enabled WHERE ai_agent_account_bindings.enabled IS DISTINCT FROM EXCLUDED.enabled`
    else await tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, whatsapp_config_id, enabled, created_by)
      VALUES (${accountId}::uuid, ${agentId}::uuid, 'whatsapp', ${account.id}::uuid, ${enabled}, ${by}::uuid)
      ON CONFLICT (account_id, agent_id, whatsapp_config_id) WHERE whatsapp_config_id IS NOT NULL DO NOTHING`
  } else if (account.channel === 'messenger') {
    // No `overwrite`: without a row a Page is off already.
    await tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, messenger_page_id, enabled, created_by)
      VALUES (${accountId}::uuid, ${agentId}::uuid, 'messenger', ${account.id}::uuid, ${enabled}, ${by}::uuid)
      ON CONFLICT (account_id, agent_id, messenger_page_id) WHERE messenger_page_id IS NOT NULL
      DO UPDATE SET enabled=EXCLUDED.enabled WHERE ai_agent_account_bindings.enabled IS DISTINCT FROM EXCLUDED.enabled`
  } else {
    if (overwrite) await tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, instagram_account_id, enabled, created_by)
      VALUES (${accountId}::uuid, ${agentId}::uuid, 'instagram', ${account.id}::uuid, ${enabled}, ${by}::uuid)
      ON CONFLICT (account_id, agent_id, instagram_account_id) WHERE instagram_account_id IS NOT NULL
      DO UPDATE SET enabled=EXCLUDED.enabled WHERE ai_agent_account_bindings.enabled IS DISTINCT FROM EXCLUDED.enabled`
    else await tx.$executeRaw`INSERT INTO ai_agent_account_bindings(account_id, agent_id, channel, instagram_account_id, enabled, created_by)
      VALUES (${accountId}::uuid, ${agentId}::uuid, 'instagram', ${account.id}::uuid, ${enabled}, ${by}::uuid)
      ON CONFLICT (account_id, agent_id, instagram_account_id) WHERE instagram_account_id IS NOT NULL DO NOTHING`
  }
}

/** Parses a { channel, account_id } body part; throws invalid_input ('messenger' too while MESSENGER_AUTOMATION_ENABLED is off). */
export function parseTarget(value: unknown): AccountTarget {
  const v = value as Record<string, unknown> | null
  if (!v || typeof v !== 'object' || !(accountChannels() as string[]).includes(v.channel as string) || !isAgentId(v.account_id)) {
    throw new AgentError('invalid_input')
  }
  return { channel: v.channel as AccountChannel, account_id: v.account_id as string }
}

type Change = { agentId: string; on: boolean } | { only: string | null }

/**
 * One write in one transaction: lock the AI settings row (serialises saves),
 * check the agent and the account belong to this workspace, write the rows,
 * keep the channel switch in step (not Messenger's: setMessengerAi), audit, and return the fresh view.
 */
async function write(ctx: TenantContext, target: AccountTarget, change: Change): Promise<AiChannelsView> {
  if (!isAdmin(ctx)) throw new AgentError('forbidden')
  const agentId = 'agentId' in change ? change.agentId : change.only
  if (agentId !== null && !isAgentId(agentId)) throw new AgentError('not_found')
  const turningOn = 'agentId' in change ? change.on : change.only !== null
  return withTenant(ctx, async (tx) => {
    const { accountId } = ctx
    const config = await readConfig(tx, accountId, true)
    if (!config) throw new AgentError('not_configured')
    await ensureDefaultAgent(tx, accountId, ctx.userId ?? null)
    const agents = await selectAgents(tx, accountId)
    const agent = agentId ? agents.find((a) => a.id === agentId) : undefined
    if (agentId && !agent) throw new AgentError('not_found')
    const accounts = (await readAccounts(tx, accountId)).filter((a) => a.channel === target.channel)
    const account = accounts.find((a) => a.id === target.account_id)
    if (!account) throw new AgentError('not_found')
    const channel = target.channel
    if (turningOn) {
      if (!(await configured(config))) throw new AgentError('not_configured')
      await requireFeature(tx, accountId, 'ai_assistant')
      if (channel !== 'whatsapp') await requireFeature(tx, accountId, channel)
      if (account.connection === 'disconnected') throw new AgentError('account_disconnected')
    }
    const columnWas = channel !== 'messenger' && config[COLUMN[channel]] === true
    let columnChanged = false

    // Channels tab: nobody else answers this account.
    if ('only' in change) {
      for (const other of agents) if (other.id !== change.only) await putBinding(tx, ctx, other.id, account, false)
    }
    if (turningOn && agent) {
      if (channel !== 'messenger' && !columnWas) {
        // The channel was off: only this account starts answering, and only with this agent.
        for (const g of agents) for (const y of accounts) if (g.id !== agent.id || y.id !== account.id) await putBinding(tx, ctx, g.id, y, false)
        await setColumn(tx, accountId, channel, true)
        columnChanged = true
      }
      if (!(agent.channels ?? []).includes(channel)) {
        if (channel !== 'messenger') for (const y of accounts) if (y.id !== account.id) await putBinding(tx, ctx, agent.id, y, false, false)
        await tx.$executeRaw`UPDATE ai_agents SET channels = array_append(channels, ${channel}::text)
          WHERE account_id=${accountId}::uuid AND id=${agent.id}::uuid AND NOT (${channel}::text = ANY(channels))`
      }
      await putBinding(tx, ctx, agent.id, account, true)
    } else {
      if (agent) await putBinding(tx, ctx, agent.id, account, false)
      // The last account that answered on this channel: the channel goes off.
      if (channel !== 'messenger' && columnWas) {
        const rows = await readBindings(tx, accountId)
        const off = new Set(rows.filter((b) => !b.enabled).map((b) => `${b.agent_id}:${b.account_id}`))
        const answers = agents.some((g) => (g.channels ?? []).includes(channel)
          && accounts.some((y) => y.connection !== 'disconnected' && !off.has(`${g.id}:${y.id}`)))
        if (!answers) {
          await setColumn(tx, accountId, channel, false)
          columnChanged = true
        }
      }
    }
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES (${accountId}::uuid, ${ctx.userId ?? null}::uuid, 'ai.agent_accounts_updated', ${agentId ?? account.id},
        ${JSON.stringify({ channel, account_row_id: account.id, agent_id: agentId, on: turningOn, channel_changed: columnChanged })}::jsonb)`
    return readView(tx, ctx)
  })
}

/** Agent editor: this agent answers on this account, or not (admin). */
export function setAgentAccount(ctx: TenantContext, agentId: string, target: AccountTarget, on: boolean): Promise<AiChannelsView> {
  return write(ctx, target, { agentId, on })
}

/** Channels tab: this agent alone answers this account, or (null) the AI is off there (admin). */
export function setAccountAgent(ctx: TenantContext, target: AccountTarget, agentId: string | null): Promise<AiChannelsView> {
  return write(ctx, target, { only: agentId })
}

/** The master switch: whether the AI answers customers at all (admin). */
export async function setAiActive(ctx: TenantContext, on: boolean): Promise<AiChannelsView> {
  if (!isAdmin(ctx)) throw new AgentError('forbidden')
  return withTenant(ctx, async (tx) => {
    const config = await readConfig(tx, ctx.accountId, true)
    if (!config) throw new AgentError('not_configured')
    if (on) {
      if (!(await configured(config))) throw new AgentError('not_configured')
      await requireFeature(tx, ctx.accountId, 'ai_assistant')
    }
    if (config.is_active !== on) {
      await tx.$executeRaw`UPDATE ai_configs SET is_active=${on} WHERE account_id=${ctx.accountId}::uuid`
      await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
        VALUES (${ctx.accountId}::uuid, ${ctx.userId ?? null}::uuid, 'ai.master_switch', ${ctx.accountId}, ${JSON.stringify({ on })}::jsonb)`
    }
    await ensureDefaultAgent(tx, ctx.accountId, ctx.userId ?? null)
    return readView(tx, ctx)
  })
}

/**
 * v1.5-i: the website chat AI switch for the whole workspace (admin). Turning it on needs WEBCHAT_AI_ENABLED, the plan's
 * website chat and AI replies, and a provider. Audited 'ai.webchat_toggled'. Each widget keeps its own switch.
 */
export async function setWebchatAi(ctx: TenantContext, on: boolean): Promise<AiChannelsView> {
  if (!isAdmin(ctx)) throw new AgentError('forbidden')
  return withTenant(ctx, async (tx) => {
    const config = await readConfig(tx, ctx.accountId, true)
    if (!config) throw new AgentError('not_configured')
    if (on) {
      if (!webchatAiAvailable(await getEntitlements(tx, ctx.accountId))) throw new AgentError('invalid_input')
      if (!(await configured(config))) throw new AgentError('not_configured')
      await requireFeature(tx, ctx.accountId, 'ai_assistant')
    }
    if (config.webchat_auto_reply_enabled !== on) {
      await tx.$executeRaw`UPDATE ai_configs SET webchat_auto_reply_enabled=${on} WHERE account_id=${ctx.accountId}::uuid`
      await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
        VALUES (${ctx.accountId}::uuid, ${ctx.userId ?? null}::uuid, 'ai.webchat_toggled', ${ctx.accountId}, ${JSON.stringify({ on })}::jsonb)`
    }
    if (on) {
      // The default agent (created on an admin's first visit with WhatsApp and Instagram only) answers website chats too,
      // so the switch works without editing an agent. Other agents keep their own channels.
      await ensureDefaultAgent(tx, ctx.accountId, ctx.userId ?? null)
      const added = await tx.$queryRaw<{ id: string; channels: string[] }[]>`UPDATE ai_agents SET channels=array_append(channels, 'webchat'), updated_at=now()
        WHERE account_id=${ctx.accountId}::uuid AND is_default AND NOT ('webchat' = ANY(channels)) RETURNING id::text AS id, channels`
      for (const { id, channels } of added) {
        await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
          VALUES (${ctx.accountId}::uuid, ${ctx.userId ?? null}::uuid, 'ai.agent_updated', ${id}, ${JSON.stringify({ fields: ['webchat'], channels })}::jsonb)`
      }
    }
    return readView(tx, ctx)
  })
}

/**
 * v2.3-g: the workspace's Messenger AI switch (admin). Turning it on needs MESSENGER_AUTOMATION_ENABLED, the plan's Messenger and AI
 * replies, and a provider. Audited 'ai.messenger_toggled'. It chooses no agent: each Page answers only with its own.
 */
export async function setMessengerAi(ctx: TenantContext, on: boolean): Promise<AiChannelsView> {
  if (!isAdmin(ctx)) throw new AgentError('forbidden')
  return withTenant(ctx, async (tx) => {
    const config = await readConfig(tx, ctx.accountId, true)
    if (!config) throw new AgentError('not_configured')
    if (on) {
      if (!messengerAutomationEnabled()) throw new AgentError('invalid_input')
      if (!(await configured(config))) throw new AgentError('not_configured')
      await requireFeature(tx, ctx.accountId, 'ai_assistant')
      await requireFeature(tx, ctx.accountId, 'messenger')
    }
    if (config.messenger_auto_reply_enabled !== on) {
      await tx.$executeRaw`UPDATE ai_configs SET messenger_auto_reply_enabled=${on} WHERE account_id=${ctx.accountId}::uuid`
      await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
        VALUES (${ctx.accountId}::uuid, ${ctx.userId ?? null}::uuid, 'ai.messenger_toggled', ${ctx.accountId}, ${JSON.stringify({ on })}::jsonb)`
    }
    return readView(tx, ctx)
  })
}
