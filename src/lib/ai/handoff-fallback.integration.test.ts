// What an AI agent does when it does not know (v1.5-c) on a real PostgreSQL: saving the choices, who gets the chat, and
// one hand-over message per customer message. Meta is stubbed and the model is the in-process fake.
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { withJobScope } from '@/lib/jobs/scope'
import { lastHandlersTx } from '@/lib/inbox/handling-history'
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures'
import { loadAgentProfile, saveAgentProfile } from './agent-profile'
import { createAgent, duplicateAgent, getAgent, updateAgent } from './agents'
import { handleAutoReplyBurstJob } from './auto-reply'
import { optionsToPatch, type HandoffOptions } from './handoff-options'
import { resolveHandoffTarget } from './handoff-target'
import { createFakeTransport, setAiTransportForTests } from './providers/fake'

const OFF: HandoffOptions = { mode: 'off', message: '', onSensitive: false, to: 'default', userId: null }
const OWN_TEXT = 'Thanks, a colleague will reply soon.'
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe.skipIf(!fixtureDatabaseUrls())('AI hand-over choices on PostgreSQL', { timeout: 120_000 }, () => {
  let t: TenantPair
  let sends: string[] = []
  let meta: 'ok' | 'timeout' = 'ok'
  const sql = (text: string, values: unknown[] = []) => fixtureOwnerPool().query(text, values)
  const admin = () => t.a.users.admin.context
  const conversation = async (contactId: string, numberId = t.a.whatsappConfigId) => (await sql(
    `INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at) VALUES($1,$2,$3,$4,NOW()) RETURNING id`,
    [t.a.accountId, t.a.users.owner.userId, contactId, numberId])).rows[0].id as string
  const contact = async () => (await sql('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [t.a.accountId, t.a.users.owner.userId, `91000${String(Math.random()).slice(2, 9)}`, 'Customer'])).rows[0].id as string
  const staffReply = (conversationId: string, userId: string, minutesAgo: number) => sql(
    `INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id,created_at)
     VALUES($1,$2,'agent',$3,'text','x','sent',$4,NOW()-make_interval(mins=>$5))`,
    [t.a.accountId, conversationId, userId, `wamid.${randomUUID()}`, minutesAgo])

  beforeAll(async () => {
    t = await createTenantPair({ label: 'v15c' })
    await sql(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'
      ON CONFLICT DO NOTHING`, [t.a.accountId])
    await sql(`UPDATE ai_configs SET provider='gemini', model='gemini-test', api_key=NULL, is_active=true, auto_reply_enabled=true,
      system_prompt='[[fake:handoff]]', handoff_agent_id=$2 WHERE account_id=$1`, [t.a.accountId, t.a.users.admin.userId])
  })
  beforeEach(() => {
    sends = []
    meta = 'ok'
    vi.stubEnv('AI_FALLBACK_MESSAGE_ENABLED', 'true')
    vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key')
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url instanceof Request ? url.url : url)
      if (!/graph\.facebook\.com/.test(href)) throw new Error('network disabled in this test')
      const body = typeof init?.body === 'string' ? init.body : ''
      if (!body.includes('"text"') || body.includes('typing_indicator')) return json(200, { success: true })
      sends.push(body)
      if (meta === 'timeout') throw new DOMException('The operation timed out', 'TimeoutError')
      return json(200, { messages: [{ id: `wamid.out-${randomUUID()}` }] })
    }))
    setAiTransportForTests(createFakeTransport())
  })
  afterEach(() => { setAiTransportForTests(null); vi.unstubAllGlobals(); vi.unstubAllEnvs() })
  afterAll(async () => {
    if (t) {
      await sql('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[t.a.accountId, t.b.accountId]])
      await cleanupTenants([t.a.accountId, t.b.accountId])
    }
    await closeFixture()
    await disconnectDatabases()
  })

  describe('saving', () => {
    // The plan allows three agents.
    beforeEach(async () => { await sql('DELETE FROM ai_agents WHERE account_id=$1', [t.a.accountId]) })
    const person = (userId: string) => optionsToPatch({ ...OFF, to: 'person', userId })
    const agentInput = (name: string, handoff_rules: object) => ({ name, instructions: 'Help.', handoff_rules }) as Parameters<typeof createAgent>[1]

    it('stores, merges and clears the choices; agents and the other workspace cannot', async () => {
      const agent = await createAgent(admin(), agentInput('Saver', { keywords: ['refund'],
        ...optionsToPatch({ mode: 'custom', message: OWN_TEXT, onSensitive: true, to: 'person', userId: t.a.users.agent.userId }) }))
      expect(agent.handoff_rules).toMatchObject({ keywords: ['refund'], handoff_message: OWN_TEXT, handoff_to: 'person', handoff_user_id: t.a.users.agent.userId })
      await expect(updateAgent(t.a.users.agent.context, agent.id, { handoff_rules: optionsToPatch(OFF) })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(updateAgent(t.b.users.admin.context, agent.id, { handoff_rules: optionsToPatch(OFF) })).rejects.toMatchObject({ code: 'not_found' })
      expect((await getAgent(admin(), agent.id))?.handoff_rules.handoff_message).toBe(OWN_TEXT)
      const cleared = await updateAgent(admin(), agent.id, { handoff_rules: optionsToPatch(OFF) })
      expect(cleared.handoff_rules.keywords).toEqual(['refund'])
      expect(Object.keys(cleared.handoff_rules).filter((k) => k.startsWith('handoff_'))).toEqual([])
    })

    it("refuses another workspace's member or a viewer, but keeps and copies a person who has left", async () => {
      await expect(createAgent(admin(), agentInput('Cross', person(t.b.users.agent.userId)))).rejects.toThrow('Choose a person')
      await expect(createAgent(admin(), agentInput('Viewer', person(t.a.users.viewer.userId)))).rejects.toThrow('Choose a person')
      await expect(saveAgentProfile(admin(), { handoff_rules: person(t.b.users.agent.userId) })).rejects.toThrow('Choose a person')
      const agent = await createAgent(admin(), agentInput('Leaver', person(t.a.users.agent.userId)))
      await sql('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [t.a.accountId, t.a.users.agent.userId])
      try {
        expect((await updateAgent(admin(), agent.id, { handoff_rules: { keywords: ['human'], ...person(t.a.users.agent.userId) } })).handoff_rules.keywords).toEqual(['human'])
        await expect(createAgent(admin(), agentInput('Late', person(t.a.users.agent.userId)))).rejects.toThrow('Choose a person')
        expect((await duplicateAgent(admin(), agent.id)).handoff_rules.handoff_user_id).toBe(t.a.users.agent.userId)
      } finally {
        await sql("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [t.a.accountId, t.a.users.agent.userId])
      }
    })

    it('answers an error, not a database failure, when long keywords and a long message do not fit together', async () => {
      const keywords = Array.from({ length: 50 }, (_, i) => `${i}${'क'.repeat(40)}`)
      const rules = { keywords, ...optionsToPatch({ ...OFF, mode: 'custom', message: 'क'.repeat(900) }) }
      await expect(createAgent(admin(), agentInput('Long', rules))).rejects.toMatchObject({ name: 'AgentProfileError' })
      expect((await createAgent(admin(), agentInput('Long', { keywords }))).handoff_rules.keywords).toHaveLength(50)
    })
  })

  describe('who gets the chat', () => {
    const target = (conversationId: string, contactId: string, rules: Parameters<typeof resolveHandoffTarget>[0]['rules']) =>
      resolveHandoffTarget({ accountId: t.a.accountId, conversationId, contactId, rules, workspaceAgentId: t.a.users.admin.userId })
    const handlers = (accountId: string, contactId: string) => withTenant({ accountId }, (tx) => lastHandlersTx(tx, accountId, contactId), getWorkerPrisma())

    it('finds who handled the customer before, in any conversation, newest first, and only in this workspace', async () => {
      const customer = await contact()
      const secondNumber = (await sql(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
        SELECT account_id,user_id,$2,waba_id,access_token,'connected',false FROM whatsapp_config WHERE id=$1 RETURNING id`,
      [t.a.whatsappConfigId, `v15c-${randomUUID()}`])).rows[0].id as string
      const [older, now] = [await conversation(customer, secondNumber), await conversation(customer)]
      await staffReply(older, t.a.users.owner.userId, 60)
      await staffReply(older, t.a.users.agent.userId, 30)
      await staffReply(older, t.a.users.viewer.userId, 10)
      expect(await handlers(t.a.accountId, customer)).toEqual([t.a.users.viewer, t.a.users.agent, t.a.users.owner].map((u) => u.userId))
      expect(await handlers(t.b.accountId, customer)).toEqual([])
      // The viewer cannot own chats, so the next newest gets it.
      expect(await target(now, customer, { handoff_to: 'last_handler' })).toBe(t.a.users.agent.userId)

      // No access to this chat's number: the one before.
      await sql('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [t.a.accountId, t.a.users.agent.userId])
      expect(await target(now, customer, { handoff_to: 'last_handler' })).toBe(t.a.users.owner.userId)
      expect(await target(now, customer, { handoff_to: 'person', handoff_user_id: t.a.users.agent.userId })).toBe(t.a.users.admin.userId)
      await sql('DELETE FROM member_channel_scopes WHERE account_id=$1', [t.a.accountId])
      expect(await target(now, customer, { handoff_to: 'person', handoff_user_id: t.a.users.agent.userId })).toBe(t.a.users.agent.userId)
    })

    it('an assignment counts as handling; nobody left, or a member of the other workspace, falls back', async () => {
      const customer = await contact()
      const conv = await conversation(customer)
      expect(await target(conv, customer, { handoff_to: 'last_handler' })).toBe(t.a.users.admin.userId)
      expect(await target(conv, customer, { handoff_to: 'person', handoff_user_id: t.b.users.agent.userId })).toBe(t.a.users.admin.userId)
      await sql('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [conv, t.a.users.agent.userId])
      expect(await handlers(t.a.accountId, customer)).toEqual([t.a.users.agent.userId])
    })

    it('never gives the chat to someone who has left the workspace', async () => {
      const customer = await contact()
      const conv = await conversation(customer)
      await staffReply(conv, t.a.users.owner.userId, 60)
      await staffReply(conv, t.a.users.agent.userId, 30)
      await sql('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [t.a.accountId, t.a.users.agent.userId])
      try {
        expect(await target(conv, customer, { handoff_to: 'last_handler' })).toBe(t.a.users.owner.userId)
        expect(await target(conv, customer, { handoff_to: 'person', handoff_user_id: t.a.users.agent.userId })).toBe(t.a.users.admin.userId)
      } finally {
        await sql("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [t.a.accountId, t.a.users.agent.userId])
      }
    })

    it('resolving a chat counts as handling by the person who had it', async () => {
      const customer = await contact()
      const conv = await conversation(customer)
      await sql('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [conv, t.a.users.agent.userId])
      await sql("UPDATE conversations SET status='closed' WHERE id=$1", [conv])
      // Only the 'resolved' event is left to name them.
      await sql("DELETE FROM conversation_handling_events WHERE conversation_id=$1 AND kind<>'resolved'", [conv])
      expect(await handlers(t.a.accountId, customer)).toEqual([t.a.users.agent.userId])
    })
  })

  describe('a hand-over in the burst job', () => {
    async function inbound() {
      const contactId = await contact()
      const conversationId = await conversation(contactId)
      const inboundMessageId = `wamid.in-${randomUUID()}`
      const messageId = (await sql(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
        VALUES($1,$2,'customer','text','Do you ship to Iceland?',$3) RETURNING id`, [t.a.accountId, conversationId, inboundMessageId])).rows[0].id as string
      return { conversationId, contactId, configOwnerUserId: t.a.users.owner.userId, messageId, inboundMessageId, requireHandoffOnUnavailable: false }
    }
    // As the worker runs it.
    const runJob = (job: Record<string, unknown>) => withJobScope({ accountId: t.a.accountId, role: 'owner' }, () => handleAutoReplyBurstJob(t.a.accountId, job))
    const intents = async (inboundId: string) => (await sql('SELECT idempotency_key, status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2',
      [t.a.accountId, `%${inboundId}`])).rows
    const chat = async (id: string) => (await sql('SELECT bot_paused, assigned_agent_id FROM conversations WHERE id=$1', [id])).rows[0]
    const aiTexts = async (id: string) => (await sql("SELECT content_text FROM messages WHERE conversation_id=$1 AND sender_type='bot' AND ai_generated", [id])).rows.map((r) => r.content_text)

    beforeAll(async () => {
      vi.stubEnv('AI_FALLBACK_MESSAGE_ENABLED', 'true')
      await sql('DELETE FROM ai_agents WHERE account_id=$1', [t.a.accountId])
      await saveAgentProfile(admin(), { handoff_rules: optionsToPatch({ mode: 'custom', message: OWN_TEXT, onSensitive: false, to: 'person', userId: t.a.users.agent.userId }) })
      expect((await loadAgentProfile(admin()))?.handoff_rules.handoff_message).toBe(OWN_TEXT)
    })

    it('sends one message, pauses and assigns; a replay sends nothing', async () => {
      const job = await inbound()
      await runJob(job)
      await runJob(job)
      expect(sends).toHaveLength(1)
      expect(await aiTexts(job.conversationId)).toEqual([OWN_TEXT])
      expect(await intents(job.inboundMessageId)).toEqual([{ idempotency_key: `${t.a.accountId}:ai-handoff:${job.inboundMessageId}`, status: 'accepted' }])
      expect(await chat(job.conversationId)).toEqual({ bot_paused: true, assigned_agent_id: t.a.users.agent.userId })
    })

    it('a Meta timeout leaves one intent to check, pauses the chat and is never sent again', async () => {
      meta = 'timeout'
      const job = await inbound()
      await runJob(job)
      expect(await intents(job.inboundMessageId)).toMatchObject([{ status: 'unknown' }])
      expect(await chat(job.conversationId)).toMatchObject({ bot_paused: true })
      const before = sends.length
      expect(before).toBe(1)
      // Even with the stage checkpoint gone and the AI switched on again, the intent stops a second send.
      meta = 'ok'
      await sql("UPDATE conversations SET bot_paused=false, ai_autoreply_disabled=false, assigned_agent_id=NULL WHERE id=$1", [job.conversationId])
      await sql('DELETE FROM inbound_action_steps WHERE message_id=$1', [job.messageId])
      await runJob(job)
      expect(sends).toHaveLength(before)
      expect(await intents(job.inboundMessageId)).toMatchObject([{ status: 'unknown' }])
    })

    it.each(['accepted', 'dispatching'])('a worker that stopped after the message (%s) but before the pause: the chat still goes to a person, with no second message', async (status) => {
      const job = await inbound()
      await sql("INSERT INTO inbound_action_steps(account_id,message_id,stage) VALUES($1,$2,'ai_reply_burst')", [t.a.accountId, job.messageId])
      await sql('INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,$3)',
        [t.a.accountId, `${t.a.accountId}:ai-handoff:${job.inboundMessageId}`, status])
      await expect(runJob(job)).rejects.toMatchObject({ name: 'UncertainDispatchError' })
      expect(sends).toHaveLength(0)
      expect(await chat(job.conversationId)).toEqual({ bot_paused: true, assigned_agent_id: t.a.users.admin.userId })
    })

    it('an interrupted turn without a hand-over message, or with the switch off, leaves the chat as it is', async () => {
      const job = await inbound()
      await sql("INSERT INTO inbound_action_steps(account_id,message_id,stage) VALUES($1,$2,'ai_reply_burst')", [t.a.accountId, job.messageId])
      await expect(runJob(job)).rejects.toMatchObject({ name: 'UncertainDispatchError' })
      expect(await chat(job.conversationId)).toEqual({ bot_paused: false, assigned_agent_id: null })
      await sql("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'accepted')",
        [t.a.accountId, `${t.a.accountId}:ai-handoff:${job.inboundMessageId}`])
      vi.stubEnv('AI_FALLBACK_MESSAGE_ENABLED', '')
      await expect(runJob(job)).rejects.toMatchObject({ name: 'UncertainDispatchError' })
      expect(await chat(job.conversationId)).toEqual({ bot_paused: false, assigned_agent_id: null })
    })

    it('switch off: no message, no intent, the person of the AI settings', async () => {
      vi.stubEnv('AI_FALLBACK_MESSAGE_ENABLED', '')
      const job = await inbound()
      await runJob(job)
      expect(sends).toHaveLength(0)
      expect(await intents(job.inboundMessageId)).toEqual([])
      expect(await chat(job.conversationId)).toEqual({ bot_paused: true, assigned_agent_id: t.a.users.admin.userId })
    })
  })
})
