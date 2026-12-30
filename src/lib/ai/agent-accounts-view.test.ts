import { describe, expect, it } from 'vitest'
import {
  accountState, accountStateText, agentCounts, agentCovers, coveringAgents, switchesBlocked,
  type AiChannelsView, type BindingAgentView, type ChannelAccountView,
} from './agent-accounts-view'

const agent = (id: string, over: Partial<BindingAgentView> = {}): BindingAgentView => ({
  id, name: id, enabled: true, is_default: false, channels: ['whatsapp', 'instagram'], ...over,
})
const account = (id: string, over: Partial<ChannelAccountView> = {}): ChannelAccountView => ({
  id, channel: 'whatsapp', name: id, detail: null, connection: 'connected', needs_page: false, ...over,
})
const view = (over: Partial<AiChannelsView> = {}): AiChannelsView => ({
  can_edit: true, ai_active: true, configured: true, plan_ai: true, instagram_available: true,
  channel_on: { whatsapp: true, instagram: true }, webchat: { available: false, on: false },
  agents: [agent('Assistant', { is_default: true }), agent('Sales', { channels: ['whatsapp'] })],
  accounts: [account('wa1'), account('wa2'), account('ig1', { channel: 'instagram' }), account('ig2', { channel: 'instagram' })],
  bindings: [],
  ...over,
})

describe('where the AI answers', () => {
  it('with no rows, every agent with the channel covers every account (today’s behaviour)', () => {
    const v = view()
    expect(coveringAgents(v, v.accounts[0]).map((a) => a.id)).toEqual(['Assistant', 'Sales'])
    expect(accountState(v, v.accounts[0])).toEqual({ kind: 'on', agent: v.agents[0], others: 1 })
    expect(agentCounts(v, 'Sales')).toEqual({ whatsapp: { on: 2, total: 2 }, instagram: { on: 0, total: 2 } })
  })

  it('a channel switch that is off covers nothing on that channel', () => {
    const v = view({ channel_on: { whatsapp: true, instagram: false } })
    expect(accountState(v, v.accounts[2])).toEqual({ kind: 'off' })
    expect(agentCounts(v, 'Assistant').instagram).toEqual({ on: 0, total: 2 })
  })

  it('an off row excludes and an explicit row goes first', () => {
    const v = view({ bindings: [{ agent_id: 'Assistant', account_id: 'wa1', enabled: false }, { agent_id: 'Sales', account_id: 'wa2', enabled: true }] })
    expect(agentCovers(v, v.agents[0], v.accounts[0])).toBe(false)
    expect(coveringAgents(v, v.accounts[1]).map((a) => a.id)).toEqual(['Sales', 'Assistant'])
    // The chosen agent alone answers there: the default no longer shares it.
    expect(accountStateText(accountState(v, v.accounts[1]))).toEqual({ key: 'on', values: { agent: 'Sales' } })
    expect(agentCounts(v, 'Assistant').whatsapp).toEqual({ on: 1, total: 2 })
  })

  it('explains every blocked state in plain words, in order', () => {
    expect(accountState(view({ configured: false }), account('wa1'))).toEqual({ kind: 'not_set_up' })
    expect(accountState(view({ plan_ai: false }), account('wa1'))).toEqual({ kind: 'plan' })
    expect(accountState(view({ ai_active: false }), account('wa1'))).toEqual({ kind: 'paused' })
    expect(accountState(view({ instagram_available: false }), account('ig1', { channel: 'instagram' }))).toEqual({ kind: 'instagram_plan' })
    expect(accountState(view(), account('wa9', { connection: 'disconnected' }))).toEqual({ kind: 'disconnected' })
    const offAgents = view({ agents: [agent('Assistant', { enabled: false })] })
    expect(accountState(offAgents, account('wa1'))).toEqual({ kind: 'no_agent' })
    expect(accountStateText({ kind: 'not_set_up' })).toEqual({ key: 'notSetUp' })
  })

  it('blocks switches for members, before setup, without the plan and while paused', () => {
    expect(switchesBlocked(view())).toBeNull()
    expect(switchesBlocked(view({ can_edit: false }))).toBe('read_only')
    expect(switchesBlocked(view({ configured: false }))).toBe('not_set_up')
    expect(switchesBlocked(view({ plan_ai: false }))).toBe('plan')
    expect(switchesBlocked(view({ ai_active: false }))).toBe('paused')
  })

  it('counts only connected accounts, and nothing for a channel with none', () => {
    const v = view({ accounts: [account('wa1'), account('wa2', { connection: 'disconnected' })] })
    expect(agentCounts(v, 'Assistant')).toEqual({ whatsapp: { on: 1, total: 1 }, instagram: null })
  })
})

describe('Messenger (v2.3-g): off until a Page has an agent of its own', () => {
  const page = account('p1', { channel: 'messenger' })
  const v = (over: Partial<AiChannelsView> = {}) => view({ accounts: [page], messenger: { available: true, on: true }, agents: [agent('Assistant', { is_default: true, channels: ['whatsapp', 'messenger'] })], ...over })
  const chosen = [{ agent_id: 'Assistant', account_id: 'p1', enabled: true }]
  it('no row covers nothing; a chosen agent answers', () => {
    expect(coveringAgents(v(), page)).toEqual([])
    expect(accountState(v({ bindings: chosen }), page)).toMatchObject({ kind: 'on', others: 0 })
    expect(agentCounts(v({ bindings: chosen }), 'Assistant')).toMatchObject({ messenger: { on: 1, total: 1 } })
  })
  it('says when the plan or the workspace switch stops it', () => {
    expect(accountState(v({ bindings: chosen, messenger: { available: false, on: false } }), page)).toEqual({ kind: 'messenger_plan' })
    expect(accountState(v({ bindings: chosen, messenger: { available: true, on: false } }), page)).toEqual({ kind: 'messenger_off' })
    expect(accountStateText({ kind: 'messenger_off' })).toEqual({ key: 'messengerOff' })
  })
})
