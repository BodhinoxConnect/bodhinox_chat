// Exact answers (ie-h) on a real PostgreSQL: saving a pair, sending it word for word once, near misses, and that one
// workspace's pairs never reach another. Meta is stubbed and the model is the in-process fake.
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { LIMIT_CEILINGS } from '@/lib/billing/entitlements-catalogue'
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { withJobScope } from '@/lib/jobs/scope'
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures'
import { handleAutoReplyBurstJob } from './auto-reply'
import { loadExactPairs } from './exact-answers'
import { createSource, getSource, listSources, updateSourceAccess, updateSourceContent } from './knowledge-sources'
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from './providers/fake'

const QUESTION = 'What are your delivery timings in Pune'
const ANSWER = '**9 to 5**, every day.\n\n- Sundays too: https://example.com/hours'
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe.skipIf(!fixtureDatabaseUrls())('exact answers on PostgreSQL', { timeout: 120_000 }, () => {
  let t: TenantPair
  let sends: string[] = []
  const sql = (text: string, values: unknown[] = []) => fixtureOwnerPool().query(text, values)
  const admin = (tenant: TenantFixture = t.a) => tenant.users.admin.context
  const save = (over: Record<string, unknown> = {}, tenant: TenantFixture = t.a) =>
    createSource(admin(tenant), { kind: 'qa', question: QUESTION, answer: ANSWER, exact: true, ...over })
  const documentOf = async (sourceId: string) => (await sql('SELECT id::text FROM ai_knowledge_documents WHERE source_id=$1', [sourceId])).rows[0].id as string
  const stored = async (id: string) => (await sql('SELECT exact_answer, alt_questions FROM ai_knowledge_sources WHERE id=$1', [id])).rows[0]

  async function inbound(text: string) {
    const contactId = (await sql('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
      [t.a.accountId, t.a.users.owner.userId, `91000${String(Math.random()).slice(2, 9)}`, 'Customer'])).rows[0].id as string
    const conversationId = (await sql(
      'INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at) VALUES($1,$2,$3,$4,NOW()) RETURNING id',
      [t.a.accountId, t.a.users.owner.userId, contactId, t.a.whatsappConfigId])).rows[0].id as string
    const inboundMessageId = `wamid.in-${randomUUID()}`
    const messageId = (await sql(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
      VALUES($1,$2,'customer','text',$3,$4) RETURNING id`, [t.a.accountId, conversationId, text, inboundMessageId])).rows[0].id as string
    return { conversationId, contactId, configOwnerUserId: t.a.users.owner.userId, messageId, inboundMessageId, requireHandoffOnUnavailable: false }
  }
  // As the worker runs it.
  const runJob = (job: Record<string, unknown>) => withJobScope({ accountId: t.a.accountId, role: 'owner' }, () => handleAutoReplyBurstJob(t.a.accountId, job))
  const events = async (conversationId: string) => (await sql(
    'SELECT outcome, reason, reply_text, sources FROM ai_reply_events WHERE conversation_id=$1 ORDER BY created_at', [conversationId])).rows
  const chat = async (id: string) => (await sql('SELECT bot_paused, ai_reply_count FROM conversations WHERE id=$1', [id])).rows[0]
  const usage = async () => (await sql(`SELECT (SELECT count(*)::int FROM ai_usage_log WHERE account_id=$1) AS logged,
    (SELECT COALESCE(sum(value),0)::int FROM usage_counters WHERE account_id=$1 AND metric IN ('ai_credit_quarters','ai_tokens')) AS used`, [t.a.accountId])).rows[0]
  const sentTexts = () => sends.map((body) => (JSON.parse(body) as { text: { body: string } }).text.body)
  const modelCalls = () => fakeCalls().filter((c) => c.kind === 'chat')

  beforeAll(async () => {
    t = await createTenantPair({ label: 'ieh' })
    for (const tenant of [t.a, t.b]) {
      await sql(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
        SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'
        ON CONFLICT DO NOTHING`, [tenant.accountId])
    }
    await sql(`UPDATE ai_configs SET provider='gemini', model='gemini-test', api_key=NULL, is_active=true, auto_reply_enabled=true, system_prompt=NULL
      WHERE account_id=$1`, [t.a.accountId])
    await sql('DELETE FROM ai_agents WHERE account_id=$1', [t.a.accountId])
  })
  beforeEach(async () => {
    sends = []
    resetFakeCalls()
    vi.stubEnv('AI_EXACT_ANSWERS_ENABLED', 'true')
    vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key')
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url instanceof Request ? url.url : url)
      if (!/graph\.facebook\.com/.test(href)) throw new Error('network disabled in this test')
      const body = typeof init?.body === 'string' ? init.body : ''
      if (!body.includes('"text"') || body.includes('typing_indicator')) return json(200, { success: true })
      sends.push(body)
      return json(200, { messages: [{ id: `wamid.out-${randomUUID()}` }] })
    }))
    setAiTransportForTests(createFakeTransport())
    await sql('DELETE FROM ai_knowledge_sources WHERE account_id=ANY($1::uuid[])', [[t.a.accountId, t.b.accountId]])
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

  it('a matching message gets the stored answer once, word for word, without the model or a credit', async () => {
    const source = await save({ alt_questions: ['When do you deliver', 'डिलीवरी कब होती है'] })
    expect(source).toMatchObject({ qa: true, exact_answer: true, alt_questions: ['When do you deliver', 'डिलीवरी कब होती है'] })
    const before = await usage()
    const job = await inbound('Hi, WHEN do you deliver??')
    await runJob(job)
    await runJob(job)
    expect(sentTexts()).toEqual([ANSWER])
    expect(modelCalls()).toHaveLength(0)
    expect(await events(job.conversationId)).toEqual([{
      outcome: 'replied', reason: 'exact_answer', reply_text: ANSWER, sources: [expect.objectContaining({ document_id: await documentOf(source.id) })],
    }])
    expect(await chat(job.conversationId)).toEqual({ bot_paused: false, ai_reply_count: 1 })
    expect(await usage()).toEqual(before)
    const hindi = await inbound('डिलीवरी कब होती है?')
    await runJob(hindi)
    expect(sentTexts()).toEqual([ANSWER, ANSWER])
  })

  it('a near miss gets one model answer, with the pair as a source', async () => {
    const source = await save()
    const job = await inbound('What are your delivery timings in Mumbai')
    await runJob(job)
    expect(sends).toHaveLength(1)
    expect(sentTexts()).not.toContain(ANSWER)
    expect(modelCalls()).toHaveLength(1)
    expect(modelCalls()[0].systemPrompt).toContain(QUESTION)
    const [event] = await events(job.conversationId)
    expect(['answered', 'answered_low_confidence']).toContain(event.reason)
    expect((event.sources as { document_id: string }[]).map((s) => s.document_id)).toContain(await documentOf(source.id))
  })

  it("never uses, shows or changes another workspace's pair", async () => {
    const theirs = await save({ answer: 'Text of workspace B' }, t.b)
    expect(await loadExactPairs(t.a.accountId)).toEqual([])
    expect(await loadExactPairs(t.b.accountId)).toHaveLength(1)
    const job = await inbound(QUESTION)
    await runJob(job)
    expect(sends).toHaveLength(1)
    expect(sentTexts().join()).not.toContain('Text of workspace B')
    expect(modelCalls()).toHaveLength(1)
    expect(modelCalls()[0].systemPrompt).not.toContain('Text of workspace B')
    expect(await getSource(admin(), theirs.id)).toBeNull()
    await expect(updateSourceContent(admin(), theirs.id, { question: 'x', answer: 'y', exact: false })).rejects.toMatchObject({ code: 'not_found' })
    const rows = await withTenant({ accountId: t.a.accountId, role: 'owner' },
      (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM ai_knowledge_sources WHERE id=${theirs.id}::uuid`, getPrisma())
    expect(rows).toEqual([])
    expect(await stored(theirs.id)).toMatchObject({ exact_answer: true })
  })

  it('switch off: the model answers, a create stores an ordinary pair and an edit keeps the stored settings', async () => {
    const on = await save({ alt_questions: ['When do you deliver'] })
    vi.stubEnv('AI_EXACT_ANSWERS_ENABLED', '')
    const job = await inbound(QUESTION)
    await runJob(job)
    expect(sentTexts()).not.toContain(ANSWER)
    expect(modelCalls()).toHaveLength(1)
    expect((await events(job.conversationId)).map((e) => e.reason)).not.toContain('exact_answer')
    const off = await save({ question: 'Other', alt_questions: ['Another'] })
    expect(await stored(off.id)).toEqual({ exact_answer: false, alt_questions: [] })
    await updateSourceContent(admin(), on.id, { question: QUESTION, answer: 'New', exact: false, alt_questions: [] })
    expect(await stored(on.id)).toEqual({ exact_answer: true, alt_questions: ['When do you deliver'] })
  })

  it('an edit changes the settings, is audited and is used at once', async () => {
    const source = await save({ exact: undefined })
    expect(await stored(source.id)).toEqual({ exact_answer: false, alt_questions: [] })
    await updateSourceContent(admin(), source.id, { question: QUESTION, answer: 'Now exact', exact: true, alt_questions: ['Delivery hours'] })
    expect(await stored(source.id)).toEqual({ exact_answer: true, alt_questions: ['Delivery hours'] })
    const { rows } = await sql("SELECT metadata FROM audit_logs WHERE resource_id=$1 AND action='ai.knowledge_content_updated'", [source.id])
    expect(rows).toEqual([{ metadata: { qa: true, exact: true } }])
    expect((await listSources(admin())).find((s) => s.id === source.id)).toMatchObject({ exact_answer: true, alt_questions: ['Delivery hours'] })
    await runJob(await inbound('delivery hours?'))
    expect(sentTexts()).toEqual(['Now exact'])
    // Left out: kept, also when only the wordings are left out.
    await updateSourceContent(admin(), source.id, { question: QUESTION, answer: 'Now exact', exact: true })
    expect(await stored(source.id)).toEqual({ exact_answer: true, alt_questions: ['Delivery hours'] })
    await updateSourceContent(admin(), source.id, { question: QUESTION, answer: 'Again' })
    expect(await stored(source.id)).toEqual({ exact_answer: true, alt_questions: ['Delivery hours'] })
    await updateSourceContent(admin(), source.id, { question: QUESTION, answer: 'Again', exact: false, alt_questions: ['Delivery hours'] })
    expect(await stored(source.id)).toEqual({ exact_answer: false, alt_questions: [] })
  })

  it('a pair kept from customers or for admins only is not used', async () => {
    const source = await save()
    await updateSourceAccess(admin(), source.id, { customer_facing: false })
    expect(await loadExactPairs(t.a.accountId)).toEqual([])
    await updateSourceAccess(admin(), source.id, { min_role: 'admin' })
    expect(await loadExactPairs(t.a.accountId)).toEqual([])
    await runJob(await inbound(QUESTION))
    expect(sentTexts()).not.toContain(ANSWER)
  })

  it('a workspace at the source ceiling: the newest pair is still used', async () => {
    // First, because the plan's own source limit is checked on a save; the others are dated a day earlier.
    await save()
    await sql(`WITH s AS (INSERT INTO ai_knowledge_sources(account_id, kind, title, status, qa, exact_answer, created_at)
        SELECT $1::uuid, 'text', 'Q'||n, 'ready', true, true, now() - interval '1 day' FROM generate_series(1,$2::int) n RETURNING id, title)
      INSERT INTO ai_knowledge_documents(account_id, title, content, source_id) SELECT $1::uuid, title, 'Question: '||title||E'\\nAnswer: old', id FROM s`,
    [t.a.accountId, LIMIT_CEILINGS.knowledge_sources - 1])
    expect(await loadExactPairs(t.a.accountId)).toHaveLength(LIMIT_CEILINGS.knowledge_sources)
    await runJob(await inbound(QUESTION))
    expect(sentTexts()).toEqual([ANSWER])
  })

  it('the reply cap, a person in the chat and a health question come before a match', async () => {
    const health = 'I have chest pain, which medicine dosage should I take?'
    await save({ alt_questions: [health] })
    const capped = await inbound(QUESTION)
    await sql('UPDATE conversations SET ai_reply_count=1000 WHERE id=$1', [capped.conversationId])
    await runJob(capped)
    expect(await events(capped.conversationId)).toMatchObject([{ outcome: 'skipped', reason: 'reply_cap' }])
    const owned = await inbound(QUESTION)
    await sql('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [owned.conversationId, t.a.users.agent.userId])
    await runJob(owned)
    const sensitive = await inbound(health)
    await runJob(sensitive)
    expect(await events(sensitive.conversationId)).toMatchObject([{ outcome: 'handed_off', reason: 'sensitive_topic' }])
    expect(await chat(sensitive.conversationId)).toMatchObject({ bot_paused: true })
    expect(sends).toEqual([])
    expect(modelCalls()).toHaveLength(0)
  })

  it('the database refuses a sixth wording and an exact answer that is not a pair; only admins save', async () => {
    const source = await save()
    await expect(sql("UPDATE ai_knowledge_sources SET alt_questions=ARRAY['1','2','3','4','5','6'] WHERE id=$1", [source.id]))
      .rejects.toMatchObject({ constraint: 'ai_knowledge_sources_alt_questions_check' })
    await expect(sql('UPDATE ai_knowledge_sources SET qa=false WHERE id=$1', [source.id]))
      .rejects.toMatchObject({ constraint: 'ai_knowledge_sources_exact_answer_check' })
    const { rows } = await sql("SELECT convalidated FROM pg_constraint WHERE conname IN ('ai_knowledge_sources_alt_questions_check','ai_knowledge_sources_exact_answer_check')")
    expect(rows).toEqual([{ convalidated: true }, { convalidated: true }])
    for (const role of ['agent', 'viewer'] as const) {
      await expect(createSource(t.a.users[role].context, { kind: 'qa', question: 'q', answer: 'a', exact: true })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(updateSourceContent(t.a.users[role].context, source.id, { question: 'q', answer: 'a', exact: false })).rejects.toMatchObject({ code: 'forbidden' })
    }
  })
})
