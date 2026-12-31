// Where the AI answers (AI → Channels and the agent editor): the shape the
// server returns and the pure rules both screens and the server share.
// Client-safe: no server imports. Ids, names and states only; no tokens.
//
// A binding row says whether one agent answers on one WhatsApp number,
// Instagram account or Facebook Page (Messenger, below). No row is the default: the agent answers there when it
// has that channel. A channel's workspace switch (ai_configs.auto_reply_enabled
// for WhatsApp, instagram_auto_reply_enabled for Instagram) still gates the
// whole channel, as the worker reads it.
//
// Messenger (v2.3-g) is off until an admin turns on two things that never change
// each other: the workspace's Messenger switch (view.messenger.on) and the agent of
// a Page. No row for a Page means nobody answers there.

export const BINDING_CHANNELS = ['whatsapp', 'instagram'] as const
export type BindingChannel = (typeof BINDING_CHANNELS)[number]
/** v2.3-g: the channels an account can be of. Facebook Pages are listed only while view.messenger is there. */
export type AccountChannel = BindingChannel | 'messenger'

export interface ChannelAccountView {
  /** whatsapp_config.id, instagram_accounts.id or messenger_pages.id. */
  id: string
  channel: AccountChannel
  /** Display name, @username, Page name or the number's id: what Settings shows. */
  name: string
  /** A second line (the number's Meta id under its name), or null. */
  detail: string | null
  /** 'attention': Meta reported a problem (token or permission); 'disconnected': removed by an admin. */
  connection: 'connected' | 'attention' | 'disconnected'
  /** Instagram (Unified Login) with no linked Facebook Page and no message yet: DMs may need the Page subscription. */
  needs_page: boolean
}

export interface BindingAgentView {
  id: string
  name: string
  enabled: boolean
  is_default: boolean
  channels: AccountChannel[]
}

export interface BindingRow {
  agent_id: string
  account_id: string
  enabled: boolean
}

export interface AiChannelsView {
  /** The caller may change these switches (admin or owner). */
  can_edit: boolean
  /** ai_configs.is_active: the master switch. */
  ai_active: boolean
  /** A provider and key are saved (AI → Setup). */
  configured: boolean
  /** The plan includes AI replies. */
  plan_ai: boolean
  /** Instagram is available to this workspace (deployment and plan). */
  instagram_available: boolean
  /** The workspace switch per channel. */
  channel_on: Record<BindingChannel, boolean>
  /** In answering order. Before an admin first opens AI, the legacy single agent (id 'legacy'). */
  agents: BindingAgentView[]
  /** WhatsApp numbers first (default first), then Instagram accounts (live first), then Facebook Pages (live first). */
  accounts: ChannelAccountView[]
  bindings: BindingRow[]
  /**
   * v1.5-i: the website chat AI. `available`: WEBCHAT_AI_ENABLED is on and the plan has website chat; `on`: the workspace
   * switch (ai_configs.webchat_auto_reply_enabled). Each widget also has its own switch (Settings > Website chat).
   */
  webchat?: { available: boolean; on: boolean }
  /**
   * v2.3-g: the Messenger AI; absent while MESSENGER_AUTOMATION_ENABLED is off. `available`: the plan has Messenger; `on`: the
   * workspace switch (ai_configs.messenger_auto_reply_enabled). A Page answers only while this is on and it has an agent.
   */
  messenger?: { available: boolean; on: boolean }
}

/** The stored choice for one agent on one account: true, false, or null (no row: the default). */
export function bindingOf(view: Pick<AiChannelsView, 'bindings'>, agentId: string, accountId: string): boolean | null {
  const row = view.bindings.find((b) => b.agent_id === agentId && b.account_id === accountId)
  return row ? row.enabled : null
}

/**
 * Whether this agent answers on this account (its channel is on, the agent has it, and it is not switched off there).
 * A Facebook Page: whether the agent was chosen for it, also while the workspace's Messenger switch is off (accountState says so).
 */
export function agentCovers(view: Pick<AiChannelsView, 'bindings' | 'channel_on'>, agent: BindingAgentView, account: ChannelAccountView): boolean {
  if (account.channel === 'messenger') return agent.channels.includes('messenger') && bindingOf(view, agent.id, account.id) === true
  return view.channel_on[account.channel] && agent.channels.includes(account.channel) && bindingOf(view, agent.id, account.id) !== false
}

/**
 * The agents that cover an account, in the order the worker prefers them
 * (hours aside): an explicit choice for this account first, then list order.
 */
export function coveringAgents(view: Pick<AiChannelsView, 'bindings' | 'channel_on' | 'agents'>, account: ChannelAccountView): BindingAgentView[] {
  const covering = view.agents.filter((a) => agentCovers(view, a, account))
  const explicit = covering.filter((a) => bindingOf(view, a.id, account.id) === true)
  return explicit.length ? [...explicit, ...covering.filter((a) => !explicit.includes(a))] : covering
}

export type AccountState =
  | { kind: 'not_set_up' }
  | { kind: 'plan' }
  | { kind: 'paused' }
  | { kind: 'instagram_plan' }
  /** v2.3-g: the plan has no Messenger. */
  | { kind: 'messenger_plan' }
  | { kind: 'disconnected' }
  | { kind: 'off' }
  /** v2.3-g: the Page has an agent, but the workspace's Messenger switch is off. */
  | { kind: 'messenger_off' }
  /** Switched on, but every agent that covers it is switched off on AI → Agents. */
  | { kind: 'no_agent' }
  | { kind: 'on'; agent: BindingAgentView; others: number }

/** What one account's row says, in the order that explains it best. */
export function accountState(view: AiChannelsView, account: ChannelAccountView): AccountState {
  if (!view.configured) return { kind: 'not_set_up' }
  if (!view.plan_ai) return { kind: 'plan' }
  if (account.channel === 'instagram' && !view.instagram_available) return { kind: 'instagram_plan' }
  if (account.channel === 'messenger' && !view.messenger?.available) return { kind: 'messenger_plan' }
  if (account.connection === 'disconnected') return { kind: 'disconnected' }
  const covering = coveringAgents(view, account)
  if (!covering.length) return { kind: 'off' }
  if (!view.ai_active) return { kind: 'paused' }
  if (account.channel === 'messenger' && !view.messenger?.on) return { kind: 'messenger_off' }
  const answering = covering.filter((a) => a.enabled)
  if (!answering.length) return { kind: 'no_agent' }
  // An agent chosen for this account shuts out the ones that cover it by default; the rest of its group share it by hours.
  const explicit = answering.filter((a) => bindingOf(view, a.id, account.id) === true)
  const group = explicit.length ? explicit : answering
  return { kind: 'on', agent: group[0], others: group.length - 1 }
}

/** Whether switches can be changed at all, and why not. */
export function switchesBlocked(view: AiChannelsView): 'read_only' | 'not_set_up' | 'plan' | 'paused' | null {
  if (!view.can_edit) return 'read_only'
  if (!view.configured) return 'not_set_up'
  if (!view.plan_ai) return 'plan'
  if (!view.ai_active) return 'paused'
  return null
}

type AgentCount = { on: number; total: number } | null

/** "WhatsApp 1 of 2": accounts this agent answers on, of the connected accounts, per channel (null when none connected; messenger only with view.messenger). */
export function agentCounts(view: AiChannelsView, agentId: string): Record<BindingChannel, AgentCount> & { messenger?: AgentCount } {
  const agent = view.agents.find((a) => a.id === agentId)
  const out: Record<BindingChannel, AgentCount> & { messenger?: AgentCount } = { whatsapp: null, instagram: null, ...(view.messenger ? { messenger: null } : {}) }
  for (const channel of [...BINDING_CHANNELS, ...(view.messenger?.available ? ['messenger' as const] : [])]) {
    const live = view.accounts.filter((a) => a.channel === channel && a.connection !== 'disconnected')
    if (!live.length || (channel === 'instagram' && !view.instagram_available)) continue
    out[channel] = { on: agent && (channel !== 'messenger' || view.messenger?.on) ? live.filter((a) => agentCovers(view, agent, a)).length : 0, total: live.length }
  }
  return out
}

/** The translation key (under AiStudio.where.state) and values for an account's one-line status. */
export function accountStateText(state: AccountState): { key: string; values?: Record<string, string | number> } {
  switch (state.kind) {
    case 'on': return state.others > 0
      ? { key: 'onMore', values: { agent: state.agent.name, count: state.others } }
      : { key: 'on', values: { agent: state.agent.name } }
    case 'no_agent': return { key: 'noAgent' }
    case 'not_set_up': return { key: 'notSetUp' }
    case 'instagram_plan': return { key: 'instagramPlan' }
    case 'messenger_plan': return { key: 'messengerPlan' }
    case 'messenger_off': return { key: 'messengerOff' }
    default: return { key: state.kind }
  }
}
