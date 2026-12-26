// v1.5-b on PostgreSQL: a voice note is answered at most once, by the first of keyword flow, keyword automation and AI, and
// never after a person or a newer text. The jobs run through the real worker entry point; only Meta and the model are fakes.
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { handleJob } from '@/lib/jobs/handlers'
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures'
import { createAgent, duplicateAgent, getAgent, updateAgent } from './agents'
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from './providers/fake'
import { enqueueVoiceFollowUp } from './transcribe/enqueue'
import { finishTranscript, type TranscriptOutcome } from './transcribe/repo'
import { markForAiReply, newestVoiceForAi, readyTranscripts } from './voice-transcripts'

type Job = Parameters<typeof handleJob>[0]
interface Chat { conversationId: string; contactId: string }
interface Note extends Chat { messageId: string; metaMessageId: string }
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe.skipIf(!fixtureDatabaseUrls())('voice notes answered by the bots (real database)', { timeout: 120_000 }, () => {
  let t: TenantPair
  let agentId: string
  let sends: string[] = []
  let meta: 'ok' | 'timeout' = 'ok'
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows
  const admin = () => t.a.users.admin.context

  async function chat(): Promise<Chat> {
    const [contact] = await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
      [t.a.accountId, t.a.users.owner.userId, `91000${String(Math.random()).slice(2, 9)}`, 'Customer'])
    const [conversation] = await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at) VALUES($1,$2,$3,$4,now()) RETURNING id',
      [t.a.accountId, t.a.users.owner.userId, contact.id, t.a.whatsappConfigId])
    return { conversationId: conversation.id, contactId: contact.id }
  }
  /** A customer message, through the worker's inbound job. */
  async function receive(c: Chat, text?: string): Promise<Note> {
    const metaMessageId = `wamid.in-${randomUUID()}`
    const contentType = text === undefined ? 'audio' : 'text'
    const [row] = await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,message_id) VALUES($1,$2,'customer',$3,$4,$5,$6) RETURNING id`,
      [t.a.accountId, c.conversationId, contentType, text ?? null, text === undefined ? 'https://lookaside.fbsbx.com/voice' : null, metaMessageId])
    await handleJob({ id: randomUUID(), type: 'inbound.actions', tenant_id: t.a.accountId, attempts: 1, max_attempts: 5, payload: {
      kind: 'message', accountId: t.a.accountId, userId: t.a.users.owner.userId, conversationId: c.conversationId, contactId: c.contactId, messageId: row.id, metaMessageId,
      contentType, contentText: text ?? null, interactiveReplyId: null, whatsappConfigId: t.a.whatsappConfigId,
      wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false } } as unknown as Job)
    return { ...c, messageId: row.id, metaMessageId }
  }
  const followUpOf = async (n: Note) => (await q("SELECT *, run_at <= now() AS due FROM jobs WHERE type='ai.voice_followup' AND dedupe_key=$1", [`voice-followup:${n.messageId}`]))[0] as Job & { due: boolean }
  const burstsOf = (c: Chat) => q("SELECT * FROM jobs WHERE type='ai.auto_reply_burst' AND payload->>'conversationId'=$1 ORDER BY created_at", [c.conversationId]) as Promise<Job[]>
  const finish = (n: Note, outcome: string | TranscriptOutcome) => finishTranscript(t.a.accountId, n.messageId, 1, typeof outcome === 'string'
    ? { status: 'ready', text: outcome, language: 'en', provider: 'openai', model: 'm', durationSeconds: 2 } : outcome)
  const followUp = async (n: Note) => handleJob(await followUpOf(n))
  /** The transcript, the follow-up job and then every burst job. */
  async function speak(n: Note, text: string) { expect(await finish(n, text)).toBe(true); await followUp(n) }
  const bursts = async (c: Chat) => { for (const job of await burstsOf(c)) await handleJob(job) }
  const state = async (c: Chat) => (await q('SELECT assigned_agent_id, lifecycle_state FROM conversations WHERE id=$1', [c.conversationId]))[0]
  const runsOf = (c: Chat) => q("SELECT status FROM flow_runs WHERE conversation_id=$1", [c.conversationId])
  const ruleRuns = async (c: Chat) => (await q('SELECT count(*)::int AS n FROM automation_logs WHERE contact_id=$1', [c.contactId]))[0].n
  const reasons = async (c: Chat) => (await q('SELECT reason FROM ai_reply_events WHERE conversation_id=$1', [c.conversationId])).map((r) => r.reason)
  const teamReply = (c: Chat) => q(`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id) VALUES($1,$2,'agent',$3,'text','Hi','sent',$4)`,
    [t.a.accountId, c.conversationId, t.a.users.agent.userId, `wamid.${randomUUID()}`])
  const assign = (c: Chat) => q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [c.conversationId, t.a.users.agent.userId])
  const untouched = async (c: Chat) => {
    expect(sends).toEqual([])
    expect(await runsOf(c)).toEqual([])
    expect(await ruleRuns(c)).toBe(0)
  }

  beforeAll(async () => {
    t = await createTenantPair({ label: 'v15b' })
    const { accountId, users: { owner } } = t.a
    await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro' ON CONFLICT DO NOTHING`, [accountId])
    await q("UPDATE ai_configs SET provider='gemini', model='gemini-test', api_key=NULL, is_active=true, auto_reply_enabled=true WHERE account_id=$1", [accountId])
    for (const a of [t.a, t.b]) await q('INSERT INTO ai_workspace_settings(account_id,transcripts_enabled) VALUES($1,true) ON CONFLICT (account_id) DO UPDATE SET transcripts_enabled=true', [a.accountId])
    const [flow] = await q(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id) VALUES($1,$2,'Zebra','active','keyword','{"keywords":["zebra"]}','start') RETURNING id`, [accountId, owner.userId])
    for (const [key, type, config] of [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: 'Flow answer', next_node_key: 'done' }], ['done', 'end', {}]] as const)
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [accountId, flow.id, key, type, JSON.stringify(config)])
    const [rule] = await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
      VALUES($1,$2,'Giraffe','keyword_match','{"keywords":["giraffe"],"match_type":"contains"}',true,'whatsapp') RETURNING id`, [accountId, owner.userId])
    await q(`INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_message','{"text":"Rule answer"}',0)`, [accountId, rule.id])
  }, 120_000)
  beforeEach(async () => {
    sends = []
    meta = 'ok'
    for (const [name, value] of Object.entries({ AI_VOICE_REPLIES_ENABLED: 'true', VOICE_TRANSCRIPTS_ENABLED: 'true', AI_ENABLED: '', GEMINI_API_KEY: 'test-only-gemini-key',
      AI_TRANSCRIBE_PROVIDER: 'openai', AI_TRANSCRIBE_API_KEY: 'test-only-key', AI_TRANSCRIBE_MODEL: 'test-speech' })) vi.stubEnv(name, value)
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url instanceof Request ? url.url : url)
      if (!/graph\.facebook\.com/.test(href)) throw new Error('network disabled in this test')
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { text?: { body?: string } } : {}
      if (!body.text?.body) return json(200, { success: true })
      sends.push(body.text.body)
      if (meta === 'timeout') throw new DOMException('The operation timed out', 'TimeoutError')
      return json(200, { messages: [{ id: `wamid.out-${randomUUID()}` }] })
    }))
    setAiTransportForTests(createFakeTransport())
    resetFakeCalls()
    if (!agentId) {
      agentId = (await createAgent(admin(), { name: 'Voice', instructions: 'Help.', enabled: true, answer_voice_notes: true } as Parameters<typeof createAgent>[1])).id
      // The default agent made alongside would answer first.
      await q('UPDATE ai_agents SET enabled=false WHERE account_id=$1 AND is_default', [t.a.accountId])
    }
    await updateAgent(admin(), agentId, { answer_voice_notes: true })
  })
  afterEach(async () => {
    await q('DELETE FROM routing_rules WHERE account_id=$1', [t.a.accountId])
    await q('DELETE FROM workspace_inbox_settings WHERE account_id=$1', [t.a.accountId])
    setAiTransportForTests(null)
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })
  afterAll(async () => {
    if (t) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[t.a.accountId, t.b.accountId]])
      await cleanupTenants([t.a.accountId, t.b.accountId])
    }
    await closeFixture()
    await disconnectDatabases()
  }, 60_000)

  describe('queueing', () => {
    it('commits the transcript, its job and the follow-up together, once', async () => {
      const note = await receive(await chat())
      const input = { accountId: t.a.accountId, conversationId: note.conversationId, messageId: note.messageId, inboundMessageId: note.metaMessageId,
        configOwnerUserId: t.a.users.owner.userId, requireHandoffOnUnavailable: false }
      expect(await enqueueVoiceFollowUp(input)).toBe(true)
      expect(await q("SELECT type FROM jobs WHERE payload->>'messageId'=$1 ORDER BY type", [note.messageId])).toEqual([{ type: 'ai.transcribe_audio' }, { type: 'ai.voice_followup' }])
      expect(await followUpOf(note)).toMatchObject({ due: false, lane_key: expect.stringContaining(note.conversationId) })
    })

    it.each<[string, string | TranscriptOutcome]>([['ready', 'hello'], ['failed', { status: 'failed', errorCode: 'timeout' }],
      ['empty', { status: 'empty', text: '', language: null, provider: 'openai', model: 'm', durationSeconds: 1 }]])('a %s transcript makes only its own follow-up due', async (_name, outcome) => {
      const [note, other] = [await receive(await chat()), await receive(await chat())]
      expect(await finishTranscript(t.b.accountId, note.messageId, 1, { status: 'failed', errorCode: 'timeout' })).toBe(false)
      expect((await followUpOf(note)).due).toBe(false)
      expect(await finish(note, outcome)).toBe(true)
      expect([(await followUpOf(note)).due, (await followUpOf(other)).due]).toEqual([true, false])
    })

    it('is due at once when the text was already there, and queues nothing for a chat a person has', async () => {
      const note = await receive(await chat())
      await finish(note, 'hello')
      await q("DELETE FROM jobs WHERE type='ai.voice_followup' AND dedupe_key=$1", [`voice-followup:${note.messageId}`])
      const input = { accountId: t.a.accountId, conversationId: note.conversationId, messageId: note.messageId, inboundMessageId: note.metaMessageId,
        configOwnerUserId: t.a.users.owner.userId, requireHandoffOnUnavailable: false }
      expect(await enqueueVoiceFollowUp(input)).toBe(true)
      expect((await followUpOf(note)).due).toBe(true)
      const taken = await chat()
      await assign(taken)
      expect(await followUpOf(await receive(taken))).toBeUndefined()
      const paused = await chat()
      await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [paused.conversationId])
      expect(await followUpOf(await receive(paused))).toBeUndefined()
    })
  })

  describe('one answer', () => {
    it('a spoken keyword starts the flow once', async () => {
      const note = await receive(await chat())
      await speak(note, 'Zebra.')
      await followUp(note)
      expect(sends).toEqual(['Flow answer'])
      expect(await runsOf(note)).toHaveLength(1)
      expect(await burstsOf(note)).toEqual([])
    })

    it('a keyword automation runs once and the AI is not asked', async () => {
      const note = await receive(await chat())
      await speak(note, 'I want a giraffe please')
      await followUp(note)
      expect(sends).toEqual(['Rule answer'])
      expect(await ruleRuns(note)).toBe(1)
      expect(await burstsOf(note)).toEqual([])
    })

    it('anything else gets one AI answer, also when every job runs again', async () => {
      const note = await receive(await chat())
      await speak(note, 'Do you ship to Iceland?')
      await followUp(note)
      expect(await burstsOf(note)).toHaveLength(1)
      await bursts(note)
      await bursts(note)
      await followUp(note)
      expect(sends).toHaveLength(1)
      expect(fakeCalls().filter((c) => c.kind === 'chat').at(-1)?.messages.at(-1)).toEqual({ role: 'user', content: '[Voice note] Do you ship to Iceland?' })
    })

    it('a worker that died between the AI stage and routing queues no second answer', async () => {
      const note = await receive(await chat())
      await speak(note, 'Do you ship to Iceland?')
      await q("UPDATE conversations SET lifecycle_state='bot' WHERE id=$1", [note.conversationId])
      await followUp(note)
      expect(await burstsOf(note)).toHaveLength(1)
    })

    it('its last attempt gives the chat to a person only while the AI has not taken the note (A03)', async () => {
      vi.stubEnv('INBOX_TEAM_TOOLS_ENABLED', 'true')
      // The contact's owner, who waits for the AI's turn.
      await q("INSERT INTO workspace_inbox_settings(account_id,route_to_contact_owner,auto_assign_mode) VALUES($1,true,'rules')", [t.a.accountId])
      for (const answers of [true, false]) {
        const c = await chat()
        await q('UPDATE contacts SET owner_id=$2 WHERE id=$1', [c.contactId, t.a.users.agent.userId])
        const note = await receive(c)
        await finish(note, 'Do you ship to Iceland?')
        const job = await followUpOf(note)
        if (answers) await handleJob(job)
        // As if the step after the AI's had failed, then the last attempt before its first step.
        let checks = 0
        await expect(handleJob({ ...job, attempts: job.max_attempts }, () => { if (checks++) throw new Error('database down') })).rejects.toThrow('database down')
        expect((await state(note)).assigned_agent_id, String(answers)).toBe(answers ? null : t.a.users.agent.userId)
        expect(await burstsOf(note)).toHaveLength(answers ? 1 : 0)
      }
    })

    it('an unclear stage is never repeated: it ends uncertain, with the chat routed', async () => {
      await q(`INSERT INTO routing_rules(account_id,name,assign_to) VALUES($1,'All',$2)`, [t.a.accountId, JSON.stringify({ mode: 'member', user_id: t.a.users.agent.userId })])
      const note = await receive(await chat())
      await finish(note, 'zebra')
      await q("INSERT INTO inbound_action_steps(account_id,message_id,stage) VALUES($1,$2,'voice_flow')", [t.a.accountId, note.messageId])
      for (let i = 0; i < 2; i++) await followUp(note).catch((e: Error) => expect(e.name).toBe('UncertainDispatchError'))
      await untouched(note)
      expect((await state(note)).assigned_agent_id).toBe(t.a.users.agent.userId)
    })

    it('a Meta timeout on the AI answer is not sent again', async () => {
      const note = await receive(await chat())
      await speak(note, 'Do you ship to Iceland?')
      meta = 'timeout'
      await bursts(note).catch(() => {})
      meta = 'ok'
      await bursts(note).catch(() => {})
      await followUp(note)
      expect(sends).toHaveLength(1)
    })

    it('an agent without the choice leaves the note as before', async () => {
      await updateAgent(admin(), agentId, { answer_voice_notes: false })
      const note = await receive(await chat())
      await speak(note, 'Do you ship to Iceland?')
      expect(await burstsOf(note)).toEqual([])
      expect(await reasons(note)).toEqual(['media_only'])
    })
  })

  describe('people and newer messages', () => {
    it.each<[string, (c: Chat) => Promise<unknown>]>([['was given the chat', assign], ['wrote in the chat', teamReply]])('no bot answers when a person %s while it was written out', async (_name, act) => {
      const note = await receive(await chat())
      await act(note)
      await speak(note, 'zebra')
      await untouched(note)
      expect(await burstsOf(note)).toEqual([])
    })

    it.each<[string, (c: Chat) => Promise<unknown>]>([['was given the chat', assign], ['wrote in the chat', teamReply]])('the AI stays quiet when a person %s before its burst job', async (_name, act) => {
      const note = await receive(await chat())
      await speak(note, 'Do you ship to Iceland?')
      expect(await burstsOf(note)).toHaveLength(1)
      await act(note)
      await bursts(note)
      await untouched(note)
    })

    it('a newer text is answered instead of the note', async () => {
      const c = await chat()
      const note = await receive(c)
      await receive(c, 'Are you open today?')
      await speak(note, 'zebra')
      await bursts(c)
      expect(await runsOf(c)).toEqual([])
      expect(sends).toHaveLength(1)
      expect(await reasons(c)).toContain('voice_superseded')
    })
  })

  describe('bursts', () => {
    it('a text and a voice note get one answer that read both', async () => {
      const c = await chat()
      await receive(c, 'Hello there')
      await speak(await receive(c), 'Do you ship to Iceland?')
      await bursts(c)
      expect(sends).toHaveLength(1)
      const read = fakeCalls().filter((call) => call.kind === 'chat').at(-1)!.messages.map((m) => m.content).join('\n')
      expect(read).toContain('Hello there')
      expect(read).toContain('[Voice note] Do you ship to Iceland?')
    })

    it.each([['keyword flow', 'zebra', 'Flow answer'], ['keyword automation', 'a giraffe please', 'Rule answer']])(
      'a note a %s took replaces the waiting answer to the text before it, and stands before its answer in the history', async (_name, words, answer) => {
        const c = await chat()
        await receive(c, 'Do you ship to Iceland?')
        const note = await receive(c)
        await speak(note, words)
        await bursts(c)
        expect(sends).toEqual([answer])
        const [times] = await q(`SELECT tr.updated_at < (SELECT min(created_at) FROM messages WHERE conversation_id=$2 AND sender_type='bot') AS before
          FROM message_transcripts tr WHERE tr.message_id=$1 AND tr.for_ai_reply`, [note.messageId, c.conversationId])
        expect(times).toEqual({ before: true })
      })

    it('a newer emoji reaction to a story leaves the note its turn, typed words into one do not', async () => {
      for (const [text, flow] of [['\u{1F525}', true], ['price?', false]] as const) {
        sends = []
        const c = await chat()
        const note = await receive(c)
        await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','story_reply',$3,$4)`,
          [t.a.accountId, c.conversationId, text, `wamid.in-${randomUUID()}`])
        await speak(note, 'zebra')
        expect(sends).toEqual(flow ? ['Flow answer'] : [])
      }
    })

    it('a contact card sent after a text or a note takes neither its answer (A02)', async () => {
      const card = (c: { conversationId: string }) => q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,interactive_payload,message_id)
        VALUES($1,$2,'customer','interactive','Asha','{"contacts":[{"name":"Asha","phones":[]}]}',$3)`, [t.a.accountId, c.conversationId, `wamid.in-${randomUUID()}`])
      const typed = await chat()
      await receive(typed, 'Do you ship to Iceland?')
      // More of them than the few newest rows the reply looks through.
      for (let i = 0; i < 6; i++) await card(typed)
      await bursts(typed)
      expect(sends).toHaveLength(1)
      expect(JSON.stringify(fakeCalls().filter((call) => call.kind === 'chat').at(-1)!.messages)).not.toContain('Asha')
      sends = []
      const spoken = await chat()
      const note = await receive(spoken)
      await card(spoken)
      await speak(note, 'zebra')
      expect(sends).toEqual(['Flow answer'])
    })

    it('two voice notes get one answer that read both', async () => {
      const c = await chat()
      const [first, second] = [await receive(c), await receive(c)]
      await speak(first, 'Do you ship to Iceland?')
      await speak(second, 'And to Norway?')
      await bursts(c)
      expect(sends).toHaveLength(1)
      const read = fakeCalls().filter((call) => call.kind === 'chat').at(-1)!.messages.map((m) => m.content).join('\n')
      expect(read).toContain('Iceland')
      expect(read).toContain('Norway')
    })

    it('a text is still answered when the voice note after it has no words', async () => {
      const c = await chat()
      await receive(c, 'Do you ship to Iceland?')
      const note = await receive(c)
      await finish(note, '...')
      await followUp(note)
      await bursts(c)
      expect(sends).toHaveLength(1)
      expect(await reasons(c)).toContain('voice_unreadable')
    })
  })

  describe('routing and the away message', () => {
    const rule = (conditions: object) => q('INSERT INTO routing_rules(account_id,name,assign_to,conditions) VALUES($1,$2,$3,$4)',
      [t.a.accountId, 'Rule', JSON.stringify({ mode: 'member', user_id: t.a.users.agent.userId }), JSON.stringify(conditions)])
    const closed = () => q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours,away_message_enabled,away_message)
      VALUES($1,'UTC',$2::jsonb,true,'We are away.')`, [t.a.accountId, JSON.stringify({ [['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][(new Date().getUTCDay() + 3) % 7]]: [{ start: '09:00', end: '10:00' }] })])

    it('nobody gets the chat until the keyword had its turn', async () => {
      await rule({})
      const note = await receive(await chat())
      expect(await state(note)).toEqual({ assigned_agent_id: null, lifecycle_state: 'requesting' })
      await speak(note, 'zebra')
      expect(sends).toEqual(['Flow answer'])
      expect((await state(note)).assigned_agent_id).toBe(t.a.users.agent.userId)
    })

    it('a routing rule matches the spoken words', async () => {
      await updateAgent(admin(), agentId, { answer_voice_notes: false })
      await rule({ keywords_any: ['refund'] })
      const note = await receive(await chat())
      await speak(note, 'I need a refund.')
      expect((await state(note)).assigned_agent_id).toBe(t.a.users.agent.userId)
    })

    it.each<[string, string, boolean, object]>([['has no words', '...', true, {}], ['reaches an agent without the choice', 'I need a refund.', false, { keywords_any: ['refund'] }]])(
      'a note that %s goes to a person, also when the AI answered an earlier text meanwhile', async (_name, text, choice, conditions) => {
        await updateAgent(admin(), agentId, { answer_voice_notes: choice })
        const c = await chat()
        await receive(c, 'Do you ship to Iceland?')
        const note = await receive(c)
        await bursts(c)
        expect(sends).toHaveLength(1)
        expect((await state(c)).lifecycle_state).toBe('bot')
        await rule(conditions)
        await closed()
        await speak(note, text)
        expect((await state(c))).toEqual({ assigned_agent_id: t.a.users.agent.userId, lifecycle_state: 'assigned' })
        expect(sends.slice(1)).toEqual(['We are away.'])
      })

    it.each([['without words', '...'], ['with words', 'And to Norway?']])('a late note %s changes nothing when the AI answered a newer voice note', async (_name, words) => {
      const c = await chat()
      const [late, newer] = [await receive(c), await receive(c)]
      await speak(newer, 'Do you ship to Iceland?')
      await bursts(c)
      expect(sends).toHaveLength(1)
      await followUpOf(newer)
      await q("UPDATE conversations SET lifecycle_state='bot' WHERE id=$1", [c.conversationId])
      await rule({})
      await closed()
      await speak(late, words)
      expect(await state(c)).toEqual({ assigned_agent_id: null, lifecycle_state: 'bot' })
      expect(sends).toHaveLength(1)
    })

    it('a sensitive question goes to staff as if typed, also when no agent answers voice notes', async () => {
      await updateAgent(admin(), agentId, { answer_voice_notes: false })
      await q('UPDATE ai_workspace_settings SET route_to_staff_enabled=true WHERE account_id=$1', [t.a.accountId])
      const note = await receive(await chat())
      await speak(note, 'Can I take this medicine while pregnant?')
      await followUp(note)
      expect((await q('SELECT bot_paused FROM conversations WHERE id=$1', [note.conversationId]))[0].bot_paused).toBe(true)
      expect(await q("SELECT 1 FROM ai_suggestions WHERE conversation_id=$1 AND kind='route_to_staff'", [note.conversationId])).toHaveLength(1)
      expect(sends).toEqual([])
    })

    it('a left-over log checkpoint of an unreadable note does not keep the chat from being routed', async () => {
      const note = await receive(await chat())
      await rule({})
      await finish(note, '...')
      await q("INSERT INTO inbound_action_steps(account_id,message_id,stage) VALUES($1,$2,'ai_media_skip')", [t.a.accountId, note.messageId])
      await expect(followUp(note)).rejects.toMatchObject({ name: 'UncertainDispatchError' })
      expect((await state(note)).assigned_agent_id).toBe(t.a.users.agent.userId)
    })

    it('without a text at the deadline the chat goes to a person and the away message goes once', async () => {
      await closed()
      const note = await receive(await chat())
      expect(sends).toEqual([])
      await followUp(note)
      await followUp(note)
      expect(sends).toEqual(['We are away.'])
      expect(await reasons(note)).toEqual(['voice_unreadable'])
    })

    it('with the switch turned off in between no bot runs, and the chat is still routed', async () => {
      await rule({})
      await closed()
      const note = await receive(await chat())
      vi.stubEnv('AI_VOICE_REPLIES_ENABLED', '')
      await speak(note, 'zebra')
      expect(await runsOf(note)).toEqual([])
      expect(sends).toEqual(['We are away.'])
      expect((await state(note)).assigned_agent_id).toBe(t.a.users.agent.userId)
    })
  })

  describe('workspaces and deletion', () => {
    it("never acts on or reads another workspace's note", async () => {
      const note = await receive(await chat())
      await finish(note, 'zebra')
      await markForAiReply(t.b.accountId, note.messageId)
      expect((await q('SELECT for_ai_reply FROM message_transcripts WHERE message_id=$1', [note.messageId]))[0].for_ai_reply).toBe(false)
      await markForAiReply(t.a.accountId, note.messageId)
      expect(await newestVoiceForAi(t.a.accountId, note.conversationId, null)).toBe(note.metaMessageId)
      expect(await newestVoiceForAi(t.b.accountId, note.conversationId, null)).toBeNull()
      expect((await readyTranscripts(t.a.accountId, [note.messageId])).size).toBe(1)
      expect((await readyTranscripts(t.b.accountId, [note.messageId])).size).toBe(0)
      const job = await followUpOf(note)
      await handleJob({ ...job, tenant_id: t.b.accountId } as Job)
      await handleJob({ ...job, payload: { ...job.payload, conversationId: t.b.conversationId } } as Job)
      await untouched(note)
    })

    it('only an admin changes the choice, a copy keeps it, and the app role cannot mark a note', async () => {
      for (const user of [t.a.users.agent, t.a.users.viewer])
        await expect(updateAgent(user.context, agentId, { answer_voice_notes: false })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(updateAgent(t.b.users.admin.context, agentId, { answer_voice_notes: false })).rejects.toMatchObject({ code: 'not_found' })
      expect((await getAgent(admin(), agentId))?.answer_voice_notes).toBe(true)
      expect((await duplicateAgent(admin(), agentId)).answer_voice_notes).toBe(true)
      // Switched off, the choice is kept but not shown.
      vi.stubEnv('AI_VOICE_REPLIES_ENABLED', '')
      expect(await getAgent(admin(), agentId)).not.toHaveProperty('answer_voice_notes')
      await expect(withTenant(t.a.users.owner.context, (tx) => tx.$executeRaw(Prisma.sql`UPDATE message_transcripts SET for_ai_reply=true`), getPrisma())).rejects.toThrow(/permission denied/)
    })

    it('a note the customer deleted is not answered, and its chat is still routed', async () => {
      await q(`INSERT INTO routing_rules(account_id,name,assign_to) VALUES($1,'All',$2)`, [t.a.accountId, JSON.stringify({ mode: 'member', user_id: t.a.users.agent.userId })])
      const note = await receive(await chat())
      await finish(note, 'zebra')
      await q('UPDATE messages SET deleted_by_customer_at=now() WHERE id=$1', [note.messageId])
      await followUp(note)
      await untouched(note)
      expect(await reasons(note)).toEqual([])
      expect((await state(note)).assigned_agent_id).toBe(t.a.users.agent.userId)
    })
  })
})
