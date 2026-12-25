// AI replies with buttons, lists and allowed messages (v1.5-d) on a real PostgreSQL: who may read and change the allowed
// list, and one message per customer message whatever Meta answers. Meta is stubbed and the model is a test transport.
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantContext } from '@/lib/db/tenant'
import { withJobScope } from '@/lib/jobs/scope'
import { listNeedsReview } from '@/lib/needs-review/review'
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures'
import { listAgentAssets, loadRichContext, planReply, replaceAgentAssets, type AgentAssetsInput } from './agent-assets'
import { createAgent, duplicateAgent, getAgent, updateAgent } from './agents'
import { handleAutoReplyBurstJob } from './auto-reply'
import { setAiTransportForTests } from './providers/fake'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const MENU = { kind: 'buttons', body: 'Our menu', buttons: [{ id: 'order', title: 'Order now' }] }

describe.skipIf(!fixtureDatabaseUrls())('AI rich replies on PostgreSQL', { timeout: 120_000 }, () => {
  let t: TenantPair
  let agentId: string
  let savedId: string
  let templateId: string
  let answer = ''
  let prompts: string[] = []
  let sends: Record<string, unknown>[] = []
  let meta: 'ok' | 'timeout' | 'refuse_template' = 'ok'
  const sql = (text: string, values: unknown[] = []) => fixtureOwnerPool().query(text, values)
  const admin = () => t.a.users.admin.context
  const savedMessage = async (account = t.a, payload: object | null = MENU) => (await sql(
    `INSERT INTO quick_replies(account_id,user_id,title,kind,content_text,interactive_payload) VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING id`,
    [account.accountId, account.users.owner.userId, `Menu ${randomUUID().slice(0, 8)}`, payload ? 'interactive' : 'text', payload ? null : 'Hi', payload && JSON.stringify(payload)])).rows[0].id as string
  const template = async (account = t.a, over: { body?: string; status?: string } = {}) => (await sql(
    `INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,$3,'en_US','Marketing',$4,$5) RETURNING id`,
    [account.accountId, account.users.owner.userId, `spring_${randomUUID().slice(0, 8)}`, over.status ?? 'APPROVED', over.body ?? 'Spring is here'])).rows[0].id as string
  const entry = (kind: 'saved_message' | 'template', ref_id: string, when_to_use = ''): AgentAssetsInput['assets'][number] => ({ kind, ref_id, when_to_use })
  const listed = async () => (await listAgentAssets(admin(), agentId)).assets.map((a) => a.ref_id)

  beforeAll(async () => {
    t = await createTenantPair({ label: 'v15d' })
    await sql(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT a::uuid, p.id, v.id FROM unnest($1::text[]) a, plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'
      ON CONFLICT DO NOTHING`, [[t.a.accountId, t.b.accountId]])
    await sql(`UPDATE ai_configs SET provider='gemini', model='gemini-test', api_key=NULL, is_active=true, auto_reply_enabled=true WHERE account_id=$1`, [t.a.accountId])
    await sql('DELETE FROM ai_agents WHERE account_id=$1', [t.a.accountId])
  })
  beforeEach(async () => {
    [answer, prompts, sends, meta] = ['Hello.', [], [], 'ok']
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
    vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key')
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url instanceof Request ? url.url : url)
      if (!/graph\.facebook\.com/.test(href)) throw new Error('network disabled in this test')
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      if (!body.to || body.typing_indicator) return json(200, { success: true })
      sends.push(body)
      if (meta === 'timeout') throw new DOMException('The operation timed out', 'TimeoutError')
      if (meta === 'refuse_template' && body.type === 'template') return json(400, { error: { message: 'Template is paused', code: 132015 } })
      return json(200, { messages: [{ id: `wamid.out-${randomUUID()}` }] })
    }))
    setAiTransportForTests({ embed: async (inputs) => inputs.map(() => [0]),
      chat: async ({ systemPrompt }) => { prompts.push(systemPrompt); return { text: answer, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } } } })
    if (!agentId) {
      agentId = (await createAgent(admin(), { name: 'Shop', instructions: 'Help.', enabled: true, rich_replies: true, handoff_rules: { on_low_confidence: false } } as Parameters<typeof createAgent>[1])).id
      // Only this agent answers (creating one also makes the workspace's default agent).
      await sql('UPDATE ai_agents SET enabled=false WHERE account_id=$1 AND id<>$2', [t.a.accountId, agentId])
      savedId = await savedMessage()
      templateId = await template()
    }
    await replaceAgentAssets(admin(), agentId, { assets: [entry('saved_message', savedId, 'asks for the menu'), entry('template', templateId)] })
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

  describe('the allowed list', () => {
    it('every member reads it, only admins get what can be added, only admins write, and the other workspace sees nothing', async () => {
      const full = await listAgentAssets(admin(), agentId)
      expect(full.assets).toMatchObject([
        { kind: 'saved_message', ref_id: savedId, preview: 'Our menu', when_to_use: 'asks for the menu', problem: null },
        { kind: 'template', ref_id: templateId, category: 'Marketing', preview: 'Spring is here', problem: null },
      ])
      expect(full.available?.map((a) => a.ref_id)).toEqual(expect.arrayContaining([savedId, templateId]))
      const seen = await listAgentAssets(t.a.users.viewer.context, agentId)
      expect(seen.assets).toHaveLength(2)
      expect(seen).not.toHaveProperty('available')
      await expect(replaceAgentAssets(t.a.users.agent.context, agentId, { assets: [] })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(listAgentAssets(t.b.users.admin.context, agentId)).rejects.toMatchObject({ code: 'not_found' })
      await expect(replaceAgentAssets(t.b.users.admin.context, agentId, { assets: [] })).rejects.toMatchObject({ code: 'not_found' })
    })

    it('row security holds without the app checks: no row of another workspace, no write by an agent or the worker', async () => {
      const count = (ctx: TenantContext, worker = false) => withTenant(ctx, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_agent_assets`, worker ? getWorkerPrisma() : undefined).then((r) => r[0].n)
      expect(await count(admin())).toBe(2)
      expect(await count({ accountId: t.a.accountId }, true)).toBe(2)
      expect(await count(t.b.users.admin.context)).toBe(0)
      expect(await count({ accountId: t.b.accountId }, true)).toBe(0)
      const insert = (ctx: TenantContext, account: string, worker = false) => withTenant(ctx, (tx) => tx.$executeRaw`
        INSERT INTO ai_agent_assets(account_id,agent_id,kind,quick_reply_id) VALUES(${account}::uuid,${agentId}::uuid,'saved_message',${savedId}::uuid)`, worker ? getWorkerPrisma() : undefined)
      await expect(insert(t.a.users.agent.context, t.a.accountId)).rejects.toThrow(/row-level security/)
      await expect(insert(t.b.users.admin.context, t.a.accountId)).rejects.toThrow(/row-level security/)
      await expect(insert({ accountId: t.a.accountId }, t.a.accountId, true)).rejects.toThrow(/permission denied/)
      expect(await withTenant(t.a.users.agent.context, (tx) => tx.$executeRaw`DELETE FROM ai_agent_assets`)).toBe(0)
    })

    it('the database refuses a target of another workspace, two targets, a wrong kind and a duplicate', async () => {
      const foreign = await savedMessage(t.b)
      const insert = (kind: string, quick: string | null, tpl: string | null, agent = agentId) => sql(
        'INSERT INTO ai_agent_assets(account_id,agent_id,kind,quick_reply_id,template_id) VALUES($1,$2,$3,$4,$5)', [t.a.accountId, agent, kind, quick, tpl])
      await expect(insert('saved_message', foreign, null)).rejects.toThrow(/quick_reply_fkey/)
      await expect(insert('template', null, await template(t.b))).rejects.toThrow(/template_fkey/)
      await expect(insert('saved_message', savedId, null, randomUUID())).rejects.toThrow(/agent_fkey/)
      await expect(insert('saved_message', savedId, templateId)).rejects.toThrow(/target_check/)
      await expect(insert('template', savedId, null)).rejects.toThrow(/target_check/)
      await expect(insert('flow', savedId, null)).rejects.toThrow(/check/)
      await expect(insert('saved_message', savedId, null)).rejects.toThrow(/saved_key/)
      await expect(replaceAgentAssets(admin(), agentId, { assets: [entry('saved_message', foreign)] })).rejects.toMatchObject({ code: 'not_found' })
    })

    it('saves all or nothing, refuses a new message the AI cannot send, keeps a listed one, and audits counts only', async () => {
      for (const bad of [entry('template', await template(t.a, { body: 'Hi {{1}}' })), entry('template', await template(t.a, { body: 'Hi {{customer_name}}' })), entry('template', await template(t.a, { status: 'PAUSED' })), entry('saved_message', await savedMessage(t.a, null))]) {
        await expect(replaceAgentAssets(admin(), agentId, { assets: [entry('template', templateId), bad] })).rejects.toMatchObject({ code: 'asset_unavailable', status: 400 })
      }
      expect(await listed()).toEqual([savedId, templateId])
      await sql("UPDATE message_templates SET status='PAUSED' WHERE id=$1", [templateId])
      try {
        const kept = await replaceAgentAssets(admin(), agentId, { assets: [entry('template', templateId, 'secret note'), entry('saved_message', savedId)] })
        expect(kept.assets.map((a) => [a.ref_id, a.problem])).toEqual([[templateId, 'not_approved'], [savedId, null]])
        expect((await loadRichContext({ accountId: t.a.accountId }, { id: agentId, rich_replies: true }, 'whatsapp', getWorkerPrisma()))?.assets.map((a) => [a.id, a.ref_id])).toEqual([['A1', savedId]])
      } finally {
        await sql("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [templateId])
      }
      const audit = (await sql("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='ai.agent_assets_updated' ORDER BY created_at DESC LIMIT 1", [t.a.accountId])).rows[0]
      expect(audit).toEqual({ user_id: t.a.users.admin.userId, metadata: { saved_messages: 1, templates: 1 } })
    })

    it('duplicate copies the list, deleting a message or an agent removes its rows, and the switch hides the choice', async () => {
      const copy = await duplicateAgent(admin(), agentId)
      expect(copy.rich_replies).toBe(true)
      expect((await listAgentAssets(admin(), copy.id)).assets.map((a) => [a.ref_id, a.when_to_use])).toEqual([[savedId, 'asks for the menu'], [templateId, '']])
      const extra = await savedMessage()
      await replaceAgentAssets(admin(), copy.id, { assets: [entry('saved_message', extra), entry('template', templateId)] })
      await sql('DELETE FROM quick_replies WHERE id=$1', [extra])
      expect((await listAgentAssets(admin(), copy.id)).assets.map((a) => a.ref_id)).toEqual([templateId])
      await sql('DELETE FROM ai_agents WHERE id=$1', [copy.id])
      expect((await sql('SELECT 1 FROM ai_agent_assets WHERE agent_id=$1', [copy.id])).rows).toEqual([])
      await updateAgent(admin(), agentId, { rich_replies: false })
      expect((await getAgent(admin(), agentId))?.rich_replies).toBe(false)
      await updateAgent(admin(), agentId, { rich_replies: true })
      vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
      expect(await getAgent(admin(), agentId)).not.toHaveProperty('rich_replies')
    })
  })

  describe('one reply in the burst job', () => {
    async function inbound(tap?: string) {
      const contactId = (await sql('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
        [t.a.accountId, t.a.users.owner.userId, `91000${String(Math.random()).slice(2, 9)}`, 'Customer'])).rows[0].id as string
      const conversationId = (await sql(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at) VALUES($1,$2,$3,$4,NOW()) RETURNING id`,
        [t.a.accountId, t.a.users.owner.userId, contactId, t.a.whatsappConfigId])).rows[0].id as string
      const inboundMessageId = `wamid.in-${randomUUID()}`
      const messageId = (await sql(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
        VALUES($1,$2,'customer',$4,$5,$3) RETURNING id`, [t.a.accountId, conversationId, inboundMessageId, tap ? 'interactive' : 'text', tap ?? 'What do you sell?'])).rows[0].id as string
      return { conversationId, contactId, configOwnerUserId: t.a.users.owner.userId, messageId, inboundMessageId, requireHandoffOnUnavailable: false }
    }
    const runJob = (job: Record<string, unknown>) => withJobScope({ accountId: t.a.accountId, role: 'owner' }, () => handleAutoReplyBurstJob(t.a.accountId, job))
    const intents = async (inboundId: string) => (await sql('SELECT idempotency_key, status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2',
      [t.a.accountId, `%${inboundId}`])).rows
    const sent = async (id: string) => (await sql("SELECT content_type, ai_generated, sender_type FROM messages WHERE conversation_id=$1 AND sender_type<>'customer'", [id])).rows
    /** The stage checkpoint gone: only the outbound intent is left to stop a second send. */
    const forget = (messageId: string) => sql('DELETE FROM inbound_action_steps WHERE message_id=$1', [messageId])
    const BUTTONS = 'Tea or coffee? [[ACTION {"type":"buttons","options":["Tea","Coffee"]}]]'

    it('sends the buttons once: one Meta call, one intent, one stored AI message; a replay sends nothing', async () => {
      answer = BUTTONS
      const job = await inbound()
      await runJob(job)
      await runJob(job)
      await forget(job.messageId)
      await runJob(job)
      expect(sends).toHaveLength(1)
      expect(sends[0]).toMatchObject({ type: 'interactive', interactive: { type: 'button', body: { text: 'Tea or coffee?' },
        action: { buttons: [{ reply: { id: 'ai:b1', title: 'Tea' } }, { reply: { id: 'ai:b2', title: 'Coffee' } }] } } })
      expect(await intents(job.inboundMessageId)).toEqual([{ idempotency_key: `${t.a.accountId}:ai-reply:${job.inboundMessageId}`, status: 'accepted' }])
      expect(await sent(job.conversationId)).toEqual([{ content_type: 'interactive', ai_generated: true, sender_type: 'bot' }])
      expect(prompts[0]).toContain('asks for the menu. Says: Our menu')
    })

    it('answers a tapped label as it answers typed text', async () => {
      let asked: unknown[] = []
      setAiTransportForTests({ embed: async (inputs) => inputs.map(() => [0]),
        chat: async ({ messages }) => { asked = messages; return { text: 'Tea it is.', usage: null } } })
      const job = await inbound('Tea')
      await runJob(job)
      expect(asked.at(-1)).toMatchObject({ role: 'user', content: 'Tea' })
      expect(sends).toMatchObject([{ type: 'text', text: { body: 'Tea it is.' } }])
    })

    it("left-c: fills a saved message with the reply's own contact; without a value or a backup word plain text goes", async () => {
      const greeting = await savedMessage(t.a, { ...MENU, body: 'Hi {{first_name|there}}, our menu for {{city}}' })
      await replaceAgentAssets(admin(), agentId, { assets: [entry('saved_message', greeting)] })
      answer = 'Here it is. [[ACTION {"type":"asset","id":"A1"}]]'
      const job = await inbound()
      await sql("UPDATE contacts SET name='Asha Rao', city='Pune' WHERE id=$1", [job.contactId])
      // Another workspace's contact is never read, whatever id is given.
      const plan = (contactId: string) => withJobScope({ accountId: t.a.accountId, role: 'owner' }, async () => {
        const ctx = { accountId: t.a.accountId, role: 'owner' as const }
        const context = await loadRichContext(ctx, { id: agentId, rich_replies: true }, 'whatsapp', getWorkerPrisma())
        return planReply(ctx, { action: { type: 'asset', id: 'A1' }, context: context!, text: 'Here', allow: { urls: [], domains: [] } as never, healthWorkspace: async () => false,
          reply: { contactId, conversationId: job.conversationId, inboundMessageId: job.inboundMessageId } }, getWorkerPrisma())
      })
      const foreign = (await sql("INSERT INTO contacts(account_id,user_id,phone,name,city) VALUES($1,$2,$3,'Bo','Oslo') RETURNING id",
        [t.b.accountId, t.b.users.owner.userId, `91000${String(Math.random()).slice(2, 9)}`])).rows[0].id as string
      expect(await plan(foreign)).toBeNull()
      expect(await plan(job.contactId)).toMatchObject({ payload: { body: 'Hi Asha, our menu for Pune' } })
      await runJob(job)
      expect(sends).toMatchObject([{ type: 'interactive', interactive: { body: { text: 'Hi Asha, our menu for Pune' } } }])
      const noCity = await inbound()
      await runJob(noCity)
      expect(sends).toHaveLength(2)
      expect(sends[1]).toMatchObject({ type: 'text', text: { body: 'Here it is.' } })
    })

    it('sends an allowed template by its short id, and nothing else', async () => {
      answer = 'Have a look. [[ACTION {"type":"asset","id":"A2"}]]'
      const job = await inbound()
      await runJob(job)
      const name = (await sql('SELECT name FROM message_templates WHERE id=$1', [templateId])).rows[0].name
      expect(sends).toMatchObject([{ type: 'template', template: { name, language: { code: 'en_US' } } }])
      expect(await sent(job.conversationId)).toMatchObject([{ ai_generated: true }])
    })

    it.each([
      ['before the question', true, 'Have a look. ', [{ type: 'text', text: { body: 'Have a look.' } }]],
      ['while the AI is writing', false, 'Have a look. ', [{ type: 'text', text: { body: 'Have a look.' } }]],
      ['before the question, with no other words', true, '', []],
      ['while the AI is writing, with no other words', false, '', []],
    ])('never sends a template, or its words, to a contact who opted out %s', async (_name, before, words, expected) => {
      const job = await inbound()
      const stop = () => sql('UPDATE contacts SET opted_out_at=NOW() WHERE id=$1', [job.contactId])
      if (before) await stop()
      setAiTransportForTests({ embed: async (inputs) => inputs.map(() => [0]),
        chat: async ({ systemPrompt }) => {
          prompts.push(systemPrompt)
          if (!before) await stop()
          return { text: `${words}[[ACTION {"type":"asset","id":"A2"}]]`, usage: null }
        } })
      await runJob(job)
      expect(prompts).toHaveLength(1)
      expect(prompts[0].includes('Spring is here')).toBe(!before)
      expect(sends).toMatchObject(expected)
      expect(sends).toHaveLength(expected.length)
      expect((await intents(job.inboundMessageId)).filter((i) => i.status === 'unknown')).toEqual([])
      const [chat] = (await sql('SELECT ai_autoreply_disabled FROM conversations WHERE id=$1', [job.conversationId])).rows
      expect(chat.ai_autoreply_disabled).toBe(!words) // without an answer a person takes over
    })

    it('a Meta timeout leaves one intent to check: no text, no second try, and it is in Needs review', async () => {
      answer = BUTTONS
      meta = 'timeout'
      const job = await inbound()
      await runJob(job).catch(() => {})
      expect(sends).toHaveLength(1)
      expect(await intents(job.inboundMessageId)).toMatchObject([{ status: 'unknown' }])
      meta = 'ok'
      await forget(job.messageId)
      await runJob(job).catch(() => {})
      expect(sends).toHaveLength(1)
      const item = (await listNeedsReview(admin())).items.find((i) => i.conversation_id === job.conversationId)
      expect(item).toMatchObject({ can_send_again: false, contact: { id: job.contactId } })
    })

    it('a template Meta refuses: the same answer goes once as text', async () => {
      answer = 'Have a look. [[ACTION {"type":"asset","id":"A2"}]]'
      meta = 'refuse_template'
      const job = await inbound()
      await runJob(job)
      await runJob(job)
      expect(sends.filter((s) => s.type === 'text')).toMatchObject([{ text: { body: 'Have a look.' } }])
      expect(await sent(job.conversationId)).toEqual([{ content_type: 'text', ai_generated: true, sender_type: 'bot' }])
    })

    it('switch off: the old prompt, plain text without the block, and no intent', async () => {
      vi.stubEnv('AI_RICH_REPLIES_ENABLED', '')
      answer = BUTTONS
      const job = await inbound()
      await runJob(job)
      expect(prompts[0]).not.toContain('ACTION')
      expect(sends).toMatchObject([{ type: 'text', text: { body: 'Tea or coffee?' } }])
      expect(await intents(job.inboundMessageId)).toEqual([])
      expect(await sent(job.conversationId)).toEqual([{ content_type: 'text', ai_generated: true, sender_type: 'bot' }])
    })
  })
})
