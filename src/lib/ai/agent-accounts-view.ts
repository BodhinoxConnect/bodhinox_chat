// Where the AI answers (AI → Channels and the agent editor): the shape the
// server returns and the pure rules both screens and the server share.
// Client-safe: no server imports. Ids, names and states only; no tokens.
//
// A binding row says whether one agent answers on one WhatsApp number or
// Instagram account. No row is the default: the agent answers there when it
// has that channel. A channel's workspace switch (ai_configs.auto_reply_enabled
// for WhatsApp, instagram_auto_reply_enabled for Instagram) still gates the
// whole channel, as the worker reads it.

export const BINDING_CHANNELS = ['whatsapp', 'instagram'] as const
export type BindingChannel = (typeof BINDING_CHANNELS)[number]

export interface ChannelAccountView {
  /** whatsapp_config.id or instagram_accounts.id. */
  id: string
  channel: BindingChannel
  /** Display name, @username or the number's id: what Settings shows. */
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
  channels: BindingChannel[]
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
  /** WhatsApp numbers first (default first), then Instagram accounts (live first). */
  accounts: ChannelAccountView[]
  bindings: BindingRow[]
  /**
   * v1.5-i: the website chat AI. `available`: WEBCHAT_AI_ENABLED is on and the plan has website chat; `on`: the workspace
   * switch (ai_configs.webchat_auto_reply_enabled). Each widget also has its own switch (Settings > Website chat).
   */
  webchat?: { available: boolean; on: boolean }
}

/** The stored choice for one agent on one account: true, false, or null (no row: the default). */
export function bindingOf(view: Pick<AiChannelsView, 'bindings'>, agentId: string, accountId: string): boolean | null {
  const row = view.bindings.find((b) => b.agent_id === agentId && b.account_id === accountId)
  return row ? row.enabled : null
}

/** Whether this agent answers on this account (its channel is on, the agent has it, and it is not switched off there). */
export function agentCovers(view: Pick<AiChannelsView, 'bindings' | 'channel_on'>, agent: BindingAgentView, account: ChannelAccountView): boolean {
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
  | { kind: 'disconnected' }
  | { kind: 'off' }
  /** Switched on, but every agent that covers it is switched off on AI → Agents. */
  | { kind: 'no_agent' }
  | { kind: 'on'; agent: BindingAgentView; others: number }

/** What one account's row says, in the order that explains it best. */
export function accountState(view: AiChannelsView, account: ChannelAccountView): AccountState {
  if (!view.configured) return { kind: 'not_set_up' }
  if (!view.plan_ai) return { kind: 'plan' }
  if (account.channel === 'instagram' && !view.instagram_available) return { kind: 'instagram_plan' }
  if (account.connection === 'disconnected') return { kind: 'disconnected' }
  const covering = coveringAgents(view, account)
  if (!covering.length) return { kind: 'off' }
  if (!view.ai_active) return { kind: 'paused' }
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

/** "WhatsApp 1 of 2": accounts this agent answers on, of the connected accounts, per channel (null when none connected). */
export function agentCounts(view: AiChannelsView, agentId: string): Record<BindingChannel, { on: number; total: number } | null> {
  const agent = view.agents.find((a) => a.id === agentId)
  const out = { whatsapp: null, instagram: null } as Record<BindingChannel, { on: number; total: number } | null>
  for (const channel of BINDING_CHANNELS) {
    const live = view.accounts.filter((a) => a.channel === channel && a.connection !== 'disconnected')
    if (!live.length || (channel === 'instagram' && !view.instagram_available)) continue
    out[channel] = { on: agent ? live.filter((a) => agentCovers(view, agent, a)).length : 0, total: live.length }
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
    default: return { key: state.kind }
  }
}
