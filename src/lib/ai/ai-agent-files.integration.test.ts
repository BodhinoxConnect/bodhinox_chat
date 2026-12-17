// AI replies with a picture, document or product photo (v1.5-e) on a real PostgreSQL: who may read and change an agent's
// files, a delete in the media library at the same moment, and one message per customer message whatever Meta answers.
// Meta is stubbed, the model is a test transport, and storage only signs addresses (nothing is fetched).
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantContext } from '@/lib/db/tenant'
import { prepareLibraryDelete } from '@/lib/inbox/media-library'
import { withJobScope } from '@/lib/jobs/scope'
import { listNeedsReview } from '@/lib/needs-review/review'
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures'
import { listAgentAssets, loadRichContext, replaceAgentAssets, type AgentAssetsInput } from './agent-assets'
import { createAgent, duplicateAgent } from './agents'
import { handleAutoReplyBurstJob } from './auto-reply'
import { setAiTransportForTests } from './providers/fake'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
type Kind = AgentAssetsInput['assets'][number]['kind']

describe.skipIf(!fixtureDatabaseUrls())('AI replies with files on PostgreSQL', { timeout: 120_000 }, () => {
  let t: TenantPair
  let agentId: string
  let pdf: string
  let png: string
  let savedId: string
  let answer = ''
  let prompts: string[] = []
  let sends: Record<string, unknown>[] = []
  let meta: 'ok' | 'timeout' | 'refuse_file' = 'ok'
  const sql = (text: string, values: unknown[] = []) => fixtureOwnerPool().query(text, values)
  const admin = () => t.a.users.admin.context
  const media = async (name: string, type: string, over: { account?: string; inLibrary?: boolean } = {}) => {
    const account = over.account ?? t.a.accountId
    return (await sql(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,original_name,in_library) VALUES($1,'chat-media',$2,$3,10,$4,$5) RETURNING id`,
      [account, `account-${account}/library/${randomUUID()}-${name}`, type, name, over.inLibrary ?? true])).rows[0].id as string
  }
  const entry = (kind: Kind, ref_id: string, when_to_use = ''): AgentAssetsInput['assets'][number] => ({ kind, ref_id, when_to_use })
  const save = (...assets: AgentAssetsInput['assets']) => replaceAgentAssets(admin(), agentId, { assets })
  const listed = async (id = agentId) => (await listAgentAssets(admin(), id)).assets.map((a) => [a.kind, a.ref_id])
  const stored = async (id = agentId) => (await sql('SELECT media_id FROM ai_agent_files WHERE agent_id=$1 ORDER BY position', [id])).rows.map((r) => r.media_id)

  beforeAll(async () => {
    t = await createTenantPair({ label: 'v15e' })
    await sql(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT a::uuid, p.id, v.id FROM unnest($1::text[]) a, plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'
      ON CONFLICT DO NOTHING`, [[t.a.accountId, t.b.accountId]])
    await sql(`UPDATE ai_configs SET provider='gemini', model='gemini-test', api_key=NULL, is_active=true, auto_reply_enabled=true WHERE account_id=$1`, [t.a.accountId])
    await sql('DELETE FROM ai_agents WHERE account_id=$1', [t.a.accountId])
  })
  beforeEach(async () => {
    [answer, prompts, sends, meta] = ['Hello.', [], [], 'ok']
    for (const [name, value] of Object.entries({ AI_RICH_REPLIES_ENABLED: 'true', AI_MEDIA_REPLIES_ENABLED: 'true', GEMINI_API_KEY: 'test-only-gemini-key',
      S3_ENDPOINT: 'https://storage.example.test', S3_BUCKET: 'test', S3_ACCESS_KEY_ID: 'test', S3_SECRET_ACCESS_KEY: 'test' })) vi.stubEnv(name, value)
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url instanceof Request ? url.url : url)
      if (!/graph\.facebook\.com/.test(href)) throw new Error('network disabled in this test')
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      if (!body.to || body.typing_indicator) return json(200, { success: true })
      sends.push(body)
      if (meta === 'timeout') throw new DOMException('The operation timed out', 'TimeoutError')
      if (meta === 'refuse_file' && body.type !== 'text') return json(400, { error: { message: 'Unsupported file', code: 131053 } })
      return json(200, { messages: [{ id: `wamid.out-${randomUUID()}` }] })
    }))
    setAiTransportForTests({ embed: async (inputs) => inputs.map(() => [0]),
      chat: async ({ systemPrompt }) => { prompts.push(systemPrompt); return { text: answer, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } } } })
    if (!agentId) {
      agentId = (await createAgent(admin(), { name: 'Shop', instructions: 'Help.', enabled: true, rich_replies: true, handoff_rules: { on_low_confidence: false } } as Parameters<typeof createAgent>[1])).id
      await sql('UPDATE ai_agents SET enabled=false WHERE account_id=$1 AND id<>$2', [t.a.accountId, agentId])
      pdf = await media('brochure.pdf', 'application/pdf')
      png = await media('shop.png', 'image/png')
      savedId = (await sql(`INSERT INTO quick_replies(account_id,user_id,title,kind,interactive_payload) VALUES($1,$2,'Menu','interactive',$3::jsonb) RETURNING id`,
        [t.a.accountId, t.a.users.owner.userId, JSON.stringify({ kind: 'buttons', body: 'Our menu', buttons: [{ id: 'order', title: 'Order now' }] })])).rows[0].id
    }
    await save(entry('document', pdf, 'asks for the brochure'), entry('saved_message', savedId), entry('media', png))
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

  describe('the list', () => {
    it('keeps the order across both kinds of row, names the files, and never shows a storage key', async () => {
      const view = await listAgentAssets(t.a.users.viewer.context, agentId)
      expect(view.files_available).toBe(true)
      expect(view.assets).toMatchObject([
        { kind: 'document', ref_id: pdf, name: 'brochure.pdf', when_to_use: 'asks for the brochure', preview: '', category: null, problem: null },
        { kind: 'saved_message', ref_id: savedId }, { kind: 'media', ref_id: png, name: 'shop.png' },
      ])
      expect(JSON.stringify(view)).not.toMatch(/account-|chat-media|api\/media/)
      const audit = (await sql("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='ai.agent_assets_updated' ORDER BY created_at DESC LIMIT 1", [t.a.accountId])).rows[0]
      expect(audit.metadata).toEqual({ saved_messages: 1, templates: 0, files: 2 })
    })

    it('row security is forced: no row of another workspace, no write by an agent, a viewer or the worker', async () => {
      expect((await sql("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid='ai_agent_files'::regclass")).rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true })
      const run = <T>(ctx: TenantContext, op: Parameters<typeof withTenant<T>>[1], worker = false) => withTenant(ctx, op, worker ? getWorkerPrisma() : undefined)
      const count = (ctx: TenantContext, worker = false) => run(ctx, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_agent_files`, worker).then((r) => r[0].n)
      expect([await count(admin()), await count({ accountId: t.a.accountId }, true)]).toEqual([2, 2])
      expect([await count(t.b.users.admin.context), await count({ accountId: t.b.accountId }, true)]).toEqual([0, 0])
      const extra = await media('x.pdf', 'application/pdf')
      const insert = (ctx: TenantContext, worker = false) => run(ctx, (tx) => tx.$executeRaw`
        INSERT INTO ai_agent_files(account_id,agent_id,media_id) VALUES(${t.a.accountId}::uuid,${agentId}::uuid,${extra}::uuid)`, worker)
      for (const ctx of [t.a.users.agent.context, t.a.users.viewer.context, t.b.users.admin.context]) {
        await expect(insert(ctx)).rejects.toThrow(/row-level security/)
        expect(await run(ctx, (tx) => tx.$executeRaw`DELETE FROM ai_agent_files`)).toBe(0)
      }
      await expect(insert({ accountId: t.a.accountId }, true)).rejects.toThrow(/permission denied/)
      await expect(replaceAgentAssets(t.b.users.admin.context, agentId, { assets: [] })).rejects.toMatchObject({ code: 'not_found' })
    })

    it('refuses a file of another workspace, one outside the library, a type the AI cannot send and a wrong kind; all or nothing', async () => {
      const foreign = await media('b.pdf', 'application/pdf', { account: t.b.accountId })
      await expect(save(entry('document', foreign))).rejects.toMatchObject({ code: 'not_found' })
      await expect(sql('INSERT INTO ai_agent_files(account_id,agent_id,media_id) VALUES($1,$2,$3)', [t.a.accountId, agentId, foreign])).rejects.toThrow(/media_fkey/)
      await expect(sql('INSERT INTO ai_agent_files(account_id,agent_id,media_id) VALUES($1,$2,$3)', [t.a.accountId, randomUUID(), await media('y.pdf', 'application/pdf')])).rejects.toThrow(/agent_fkey/)
      for (const bad of [entry('document', await media('inbound.pdf', 'application/pdf', { inLibrary: false })), entry('media', await media('a.webp', 'image/webp')),
        entry('document', await media('a.mp4', 'video/mp4')), entry('media', pdf), entry('document', png)]) {
        await expect(save(entry('saved_message', savedId), bad)).rejects.toMatchObject({ code: 'asset_unavailable' })
      }
      expect(await listed()).toEqual([['document', pdf], ['saved_message', savedId], ['media', png]])
    })

    it('a listed file that leaves the library stays; with the switch off a save leaves the files alone and shows none', async () => {
      const gone = await withTenant(admin(), (tx) => prepareLibraryDelete(tx, t.a.accountId, pdf, { userId: admin().userId, role: 'admin' }))
      expect(gone).toMatchObject({ outcome: 'hidden', references: expect.arrayContaining(['ai_agent']) })
      expect((await save(entry('document', pdf), entry('media', png))).assets.map((a) => a.problem)).toEqual([null, null])
      vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', '')
      const off = await save(entry('saved_message', savedId))
      expect(off).not.toHaveProperty('files_available')
      expect(off.assets.map((a) => a.kind)).toEqual(['saved_message'])
      expect(await stored()).toEqual([pdf, png])
      // A copy is complete whatever the switch says, and goes with its agent.
      const copy = await duplicateAgent(admin(), agentId)
      expect(await stored(copy.id)).toEqual([pdf, png])
      await sql('DELETE FROM ai_agents WHERE id=$1', [copy.id])
      expect(await stored(copy.id)).toEqual([])
      await sql('UPDATE media_objects SET in_library=true WHERE id=$1', [pdf])
    })

    it('ten messages saved with the switch off: the editor shows every row, a live reply keeps all ten messages', async () => {
      const ids: string[] = []
      for (let i = 0; i < 10; i++) {
        ids.push((await sql(`INSERT INTO quick_replies(account_id,user_id,title,kind,interactive_payload) VALUES($1,$2,$3,'interactive',$4::jsonb) RETURNING id`,
          [t.a.accountId, t.a.users.owner.userId, `Cap ${i}`, JSON.stringify({ kind: 'buttons', body: `Body ${i}`, buttons: [{ id: 'b', title: 'Yes' }] })])).rows[0].id)
      }
      try {
        vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', '')
        await save(...ids.map((id) => entry('saved_message', id)))
        expect(await stored()).toEqual([pdf, png])
        vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', 'true')
        const editor = (await listAgentAssets(admin(), agentId)).assets
        expect(editor).toHaveLength(12)
        expect(editor.filter((a) => a.kind === 'saved_message').map((a) => a.ref_id).sort()).toEqual([...ids].sort())
        const live = await loadRichContext(admin(), { id: agentId, rich_replies: true }, 'whatsapp')
        expect(live!.assets).toHaveLength(10)
        expect(live!.assets.map((a) => a.ref_id).sort()).toEqual([...ids].sort())
      } finally {
        await save(entry('saved_message', savedId))
        await sql('DELETE FROM quick_replies WHERE id=ANY($1::uuid[])', [ids])
      }
    })

    it('adding and deleting a file at the same moment never leaves a deleted file on the list', async () => {
      for (let i = 0; i < 6; i++) {
        const file = await media(`race-${i}.pdf`, 'application/pdf')
        const [added, removed] = await Promise.allSettled([
          save(entry('document', file)),
          withTenant(admin(), (tx) => prepareLibraryDelete(tx, t.a.accountId, file, { userId: admin().userId, role: 'admin' })),
        ])
        const [{ deleted_at }] = (await sql('SELECT deleted_at FROM media_objects WHERE id=$1', [file])).rows
        expect(removed.status).toBe('fulfilled')
        expect((await stored()).includes(file)).toBe(added.status === 'fulfilled')
        if (added.status === 'fulfilled') expect(deleted_at).toBeNull()
      }
    })
  })

  describe('one reply in the burst job', () => {
    async function inbound(text = 'Can I get the brochure?') {
      const contactId = (await sql('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
        [t.a.accountId, t.a.users.owner.userId, `91000${String(Math.random()).slice(2, 9)}`, 'Customer'])).rows[0].id as string
      const conversationId = (await sql(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at) VALUES($1,$2,$3,$4,NOW()) RETURNING id`,
        [t.a.accountId, t.a.users.owner.userId, contactId, t.a.whatsappConfigId])).rows[0].id as string
      const inboundMessageId = `wamid.in-${randomUUID()}`
      const messageId = (await sql(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
        VALUES($1,$2,'customer','text',$4,$3) RETURNING id`, [t.a.accountId, conversationId, inboundMessageId, text])).rows[0].id as string
      return { conversationId, contactId, configOwnerUserId: t.a.users.owner.userId, messageId, inboundMessageId, requireHandoffOnUnavailable: false }
    }
    const runJob = (job: Record<string, unknown>) => withJobScope({ accountId: t.a.accountId, role: 'owner' }, () => handleAutoReplyBurstJob(t.a.accountId, job))
    const intents = async (inboundId: string) => (await sql('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [t.a.accountId, `%${inboundId}`])).rows.map((r) => r.status)
    const sent = async (id: string) => (await sql("SELECT content_type, content_text, ai_generated, media_url FROM messages WHERE conversation_id=$1 AND sender_type<>'customer'", [id])).rows
    /** The stage checkpoint gone: only the outbound intent is left to stop a second send. */
    const forget = (messageId: string) => sql('DELETE FROM inbound_action_steps WHERE message_id=$1', [messageId])
    const FILE = 'Here is our brochure. [[ACTION {"type":"asset","id":"A1"}]]'

    it('sends the document once with the answer as its caption: one Meta call, one intent, one stored AI message', async () => {
      answer = FILE
      const job = await inbound()
      await runJob(job)
      await runJob(job)
      await forget(job.messageId)
      await runJob(job)
      expect(sends).toHaveLength(1)
      expect(sends[0]).toMatchObject({ type: 'document', document: { caption: 'Here is our brochure.', filename: 'brochure.pdf', link: expect.stringMatching(/^https:\/\/[a-z.]*storage\.example\.test\/.*X-Amz-Signature/) } })
      expect(await intents(job.inboundMessageId)).toEqual(['accepted'])
      const rows = await sent(job.conversationId)
      expect(rows).toEqual([{ content_type: 'document', content_text: 'Here is our brochure.', ai_generated: true, media_url: expect.stringMatching(/^\/api\/media\/object\?/) }])
      expect(rows[0].media_url).not.toContain('Signature')
      expect(prompts[0]).toContain('A1 (document) "brochure.pdf": asks for the brochure')
      expect(prompts[0]).not.toMatch(/account-|api\/media/)
    })

    it('after a Meta timeout nothing more is sent, and it is in Needs review of this workspace only', async () => {
      answer = FILE
      meta = 'timeout'
      const job = await inbound()
      await runJob(job).catch(() => {})
      meta = 'ok'
      await forget(job.messageId)
      await runJob(job).catch(() => {})
      expect(sends).toHaveLength(1)
      expect(await intents(job.inboundMessageId)).toEqual(['unknown'])
      const inReview = async (ctx: TenantContext) => (await listNeedsReview(ctx)).items.find((i) => i.conversation_id === job.conversationId)
      expect(await inReview(admin())).toMatchObject({ can_send_again: false })
      expect(await inReview(t.b.users.admin.context)).toBeUndefined()
    })

    it.each([
      ['Meta refuses the file', async () => { meta = 'refuse_file' }, 2],
      ['storage is not set up', async () => { vi.stubEnv('S3_BUCKET', '') }, 1],
    ])('the same answer goes once as text when %s', async (_name, breakIt, calls) => {
      answer = FILE
      await breakIt()
      const job = await inbound()
      await runJob(job)
      await runJob(job)
      expect(sends).toHaveLength(calls)
      expect(sends.filter((s) => s.type === 'text')).toMatchObject([{ text: { body: 'Here is our brochure.' } }])
      expect(await intents(job.inboundMessageId)).toEqual(['failed'])
      expect(await sent(job.conversationId)).toMatchObject([{ content_type: 'text', media_url: null }])
    })

    it('a file taken off the list while the AI is writing is not sent, nor one this reply was never offered', async () => {
      setAiTransportForTests({ embed: async (inputs) => inputs.map(() => [0]),
        chat: async () => { await save(entry('media', png)); return { text: FILE, usage: null } } })
      await runJob(await inbound())
      answer = 'Here. [[ACTION {"type":"asset","id":"A9"}]]'
      setAiTransportForTests({ embed: async (inputs) => inputs.map(() => [0]), chat: async () => ({ text: answer, usage: null }) })
      await runJob(await inbound())
      expect(sends.map((s) => s.type)).toEqual(['text', 'text'])
    })

    it('an answer too long for a caption goes alone, as one text', async () => {
      answer = `${Array.from({ length: 210 }, (_, i) => `word${i}`).join(' ')} [[ACTION {"type":"asset","id":"A1"}]]`
      await runJob(await inbound())
      expect(sends.map((s) => s.type)).toEqual(['text'])
    })

    it('"send photo" after a product question sends that product\'s photo, once', async () => {
      const product = (await sql(`INSERT INTO shop_products(account_id,name,status,content_reviewed_at) VALUES($1,'Cotton Kurta','published',now()) RETURNING id`, [t.a.accountId])).rows[0].id
      await sql("INSERT INTO shop_variants(account_id,product_id,sku,price_minor,track_inventory) VALUES($1,$2,'K',49900,false)", [t.a.accountId, product])
      await sql('INSERT INTO shop_product_images(account_id,product_id,media_id,position) VALUES($1,$2,$3,0)', [t.a.accountId, product, png])
      await sql(`INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness') ON CONFLICT (account_id) DO UPDATE SET published=true`, [t.a.accountId, `v15e-${t.a.accountId.slice(0, 8)}`])
      answer = '[[ACTION {"type":"photo","id":"P1"}]]'
      const job = await inbound('cotton kurta?')
      await sql(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','do you have a cotton kurta',$3,now() - interval '2 minutes'),
        ($1,$2,'bot','text','Yes, we do.',$4,now() - interval '1 minute')`, [t.a.accountId, job.conversationId, `wamid.${randomUUID()}`, `wamid.${randomUUID()}`])
      await sql("UPDATE messages SET content_text='send photo' WHERE id=$1", [job.messageId])
      await runJob(job)
      await runJob(job)
      expect(prompts.at(-1)).toContain('P1 (product photo) "Cotton Kurta"')
      expect(sends).toMatchObject([{ type: 'image', image: { caption: 'Cotton Kurta' } }])
    })

    it('switch off: one plain text, no file in the prompt, no intent, and buttons still work', async () => {
      vi.stubEnv('AI_MEDIA_REPLIES_ENABLED', '')
      answer = 'Here is our brochure. [[ACTION {"type":"photo","id":"P1"}]]'
      const job = await inbound()
      await runJob(job)
      expect(prompts[0]).not.toMatch(/brochure\.pdf|caption|"photo"/)
      expect(prompts[0]).toContain('A1 (saved message)')
      expect(sends).toMatchObject([{ type: 'text', text: { body: 'Here is our brochure.' } }])
      expect(await intents(job.inboundMessageId)).toEqual([])
      answer = 'Tea or coffee? [[ACTION {"type":"buttons","options":["Tea","Coffee"]}]]'
      await runJob(await inbound())
      expect(sends[1]).toMatchObject({ type: 'interactive' })
    })
  })
})
