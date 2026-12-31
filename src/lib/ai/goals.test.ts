import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowNodeRow, FlowRunRow, ParsedInbound } from '@/lib/flows/types';

const mocks = vi.hoisted(() => ({
  runFlowAiReply: vi.fn(),
  generateReply: vi.fn(),
  writeContactField: vi.fn(async () => true),
  removeContactTag: vi.fn(async () => true),
  dispatchOnce: vi.fn(async (_a: string, _k: string, work: () => Promise<unknown>) => work()),
  queryRaw: vi.fn(async () => [] as unknown[]),
}));

vi.mock('./flow-reply', async (importOriginal) => ({ ...(await importOriginal<typeof import('./flow-reply')>()), runFlowAiReply: mocks.runFlowAiReply }));
vi.mock('./generate', async (importOriginal) => ({ ...(await importOriginal<typeof import('./generate')>()), generateReply: mocks.generateReply }));
vi.mock('./config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config')>()),
  loadAiConfig: vi.fn(async () => ({ provider: 'openai', model: 'test-model', systemPrompt: null })),
}));
vi.mock('./budget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./budget')>()),
  reserveAi: vi.fn(async () => ({ id: 'r' })), settleAi: vi.fn(async () => {}), failAi: vi.fn(async () => {}),
}));
vi.mock('./admin-client', async (importOriginal) => ({ ...(await importOriginal<typeof import('./admin-client')>()), databaseAdmin: vi.fn(() => ({})) }));
vi.mock('@/lib/jobs/dispatch', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/jobs/dispatch')>()), dispatchOnce: mocks.dispatchOnce }));
vi.mock('@/lib/contacts/field-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/contacts/field-write')>()), writeContactField: mocks.writeContactField,
}));
vi.mock('@/lib/contacts/tag-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/contacts/tag-write')>()), removeContactTag: mocks.removeContactTag,
}));
vi.mock('@/lib/db/prisma', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db/prisma')>()), getWorkerPrisma: vi.fn(() => ({})) }));
vi.mock('@/lib/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/tenant')>()),
  withTenant: vi.fn(async (_ctx: unknown, work: (tx: unknown) => Promise<unknown>) => work({ $queryRaw: mocks.queryRaw })),
}));

import { acceptExtracted, acceptTagRemovals, EXTRACTION_MIN_CONFIDENCE, extractContactPoints, runGoalTurn, typedLeadValues, validLeadValue } from './goals';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const run = (vars: Record<string, unknown> = {}): FlowRunRow => ({
  id: '22222222-2222-4222-8222-222222222222', flow_id: '33333333-3333-4333-8333-333333333333', account_id: ACCOUNT,
  user_id: '44444444-4444-4444-8444-444444444444', contact_id: '55555555-5555-4555-8555-555555555555',
  conversation_id: '66666666-6666-4666-8666-666666666666', status: 'active', current_node_key: 'ai', transition_seq: 3,
  last_prompt_message_id: null, vars, reprompt_count: 0, started_at: '', last_advanced_at: '', ended_at: null, end_reason: null,
} as unknown as FlowRunRow);
const node = (config: Record<string, unknown>): FlowNodeRow =>
  ({ node_key: 'ai', node_type: 'ai_reply', config: { next_node_key: 'n', handoff_next: 'h', finish_next: 'f', ...config } }) as unknown as FlowNodeRow;
const text = (body: string): ParsedInbound => ({ kind: 'text', text: body, meta_message_id: 'wamid.1' }) as ParsedInbound;
const model = (json: unknown) => mocks.generateReply.mockResolvedValueOnce({ text: JSON.stringify(json), usage: { inputTokens: 1, outputTokens: 1 } });

beforeEach(() => {
  vi.clearAllMocks();
});

describe('extraction validation', () => {
  it('keeps only confident values that pass their input format', async () => {
    const result = await acceptExtracted({
      values: { name: 'Asha Rao', company: 'https://spam.example', 'custom:x': 'Pune' },
      confidence: { name: 0.95, company: 0.99, 'custom:x': EXTRACTION_MIN_CONFIDENCE - 0.01 },
    }, ['name', 'company', 'custom:x']);
    expect(result).toEqual({ values: { name: 'Asha Rao' }, refused: false });
  });
  it('a refusal counts only when nothing was given', async () => {
    expect((await acceptExtracted({ refused: true }, ['name'])).refused).toBe(true);
    expect((await acceptExtracted({ refused: true, values: { name: 'A' }, confidence: { name: 1 } }, ['name'])).refused).toBe(false);
    expect(await acceptExtracted('not json', ['name'])).toEqual({ values: {}, refused: false });
  });
  it('reads emails and phones without a model, using the input formats', async () => {
    expect(await extractContactPoints('mail me at Asha@Example.com, thanks', ['email', 'phone'])).toEqual({ email: 'asha@example.com' });
    expect(await extractContactPoints('from staff@shop.example, mine is asha@example.com', ['email'], (v) => v === 'staff@shop.example')).toEqual({ email: 'asha@example.com' });
    expect(await validLeadValue('email', 'not-an-email')).toBeNull();
    expect(await validLeadValue('name', 'two\nlines')).toBeNull();
  });
});

describe('runGoalTurn', () => {
  it('finishes at once when the step has no goals', async () => {
    expect(await runGoalTurn(run(), node({}), text('hi'))).toEqual({ outcome: 'finished' });
    expect(mocks.runFlowAiReply).not.toHaveBeenCalled();
  });

  it('writes a captured email to the run contact and finishes without another AI message', async () => {
    model({ values: {}, confidence: {} });
    const result = await runGoalTurn(run(), node({ goals: [{ type: 'capture_lead', fields: ['email'], on_refusal: 'continue' }] }),
      text('sure, it is asha@example.com'));
    expect(mocks.writeContactField).toHaveBeenCalledWith(expect.anything(), ACCOUNT, '55555555-5555-4555-8555-555555555555', 'email', 'asha@example.com');
    expect(result.outcome).toBe('finished');
    expect(result).toMatchObject({ vars: { ai_lead_email: 'asha@example.com' } });
    expect(mocks.runFlowAiReply).not.toHaveBeenCalled();
    // The extraction runs under an outbound intent keyed by run and message: a retry never calls the model twice.
    expect(mocks.dispatchOnce).toHaveBeenCalledWith(ACCOUNT, `ai-goal-extract:${run().id}:wamid.1`, expect.any(Function));
  });

  it('stores only which fields were found, and a repeated turn reads them from the contact without asking the model', async () => {
    let stored: unknown;
    mocks.dispatchOnce.mockImplementationOnce(async (_a, _k, work) => { stored = await work(); return stored; });
    model({ values: { name: 'Asha Rao' }, confidence: { name: 0.95 } });
    const step = node({ goals: [{ type: 'capture_lead', fields: ['name'], on_refusal: 'continue' }] });
    expect(await runGoalTurn(run(), step, text('I am Asha Rao'))).toMatchObject({ outcome: 'finished', vars: { ai_lead_name: 'Asha Rao' } });
    expect(stored).toEqual({ fields: ['name'], refused: false });

    mocks.dispatchOnce.mockImplementationOnce(async () => stored);
    mocks.queryRaw.mockResolvedValue([{ name: 'Asha Rao', email: null, phone: null, company: null }]);
    expect(await runGoalTurn(run(), step, text('I am Asha Rao'))).toMatchObject({ outcome: 'finished', vars: { ai_lead_name: 'Asha Rao' } });
    // A row written before this change still holds the values.
    mocks.dispatchOnce.mockImplementationOnce(async () => ({ values: { name: 'Asha Old' }, refused: false }));
    expect(await runGoalTurn(run(), step, text('I am Asha Rao'))).toMatchObject({ vars: { ai_lead_name: 'Asha Old' } });
    expect(mocks.generateReply).toHaveBeenCalledTimes(1);
    mocks.queryRaw.mockResolvedValue([]);
  });

  it('asks again when the stored result was emptied by an erasure', async () => {
    mocks.dispatchOnce.mockImplementationOnce(async () => ({}));
    mocks.runFlowAiReply.mockResolvedValueOnce({ kind: 'answered', text: 'May I have your name?', whatsappMessageId: 'm', score: 1, citations: [] });
    expect(await runGoalTurn(run(), node({ goals: [{ type: 'capture_lead', fields: ['name'], on_refusal: 'handoff' }] }), text('I am Asha')))
      .toMatchObject({ outcome: 'continue' });
    expect(mocks.writeContactField).not.toHaveBeenCalled();
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('hands off on a refusal when the goal says so, writing nothing', async () => {
    model({ refused: true });
    const result = await runGoalTurn(run(), node({ goals: [{ type: 'capture_lead', fields: ['name'], on_refusal: 'handoff' }] }), text('no thanks'));
    expect(result).toEqual({ outcome: 'handoff' });
    expect(mocks.writeContactField).not.toHaveBeenCalled();
    expect(mocks.runFlowAiReply).not.toHaveBeenCalled();
  });

  it('never writes a low-confidence answer and asks again through the AI sender', async () => {
    model({ values: { name: 'maybe Bob' }, confidence: { name: 0.4 } });
    mocks.runFlowAiReply.mockResolvedValueOnce({ kind: 'answered', text: 'May I have your name?', whatsappMessageId: 'm', score: 1, citations: [] });
    const result = await runGoalTurn(run(), node({ goals: [{ type: 'capture_lead', fields: ['name'], on_refusal: 'continue' }] }), text('hmm'));
    expect(mocks.writeContactField).not.toHaveBeenCalled();
    expect(result.outcome).toBe('continue');
  });

  it('shares the link through the AI sender with the link allowed, then finishes', async () => {
    mocks.runFlowAiReply.mockResolvedValueOnce({ kind: 'answered', text: 'Here: https://shop.example/a', whatsappMessageId: 'm', score: 1, citations: [] });
    const result = await runGoalTurn(run(), node({ goals: [{ type: 'share_link', url: 'https://shop.example/a' }] }), text('price?'));
    const args = mocks.runFlowAiReply.mock.calls[0][0];
    expect(args.allowedUrls).toEqual(['https://shop.example/a']);
    expect(args.goalGuidance).toContain('https://shop.example/a');
    expect(args.intentKey).toBe(`flow-ai-goal:${run().id}:ai:wamid.1`);
    expect(result.outcome).toBe('finished');
  });

  it('an uncertain AI send hands off instead of sending more on top of it', async () => {
    mocks.runFlowAiReply.mockResolvedValueOnce({ kind: 'unavailable', reason: 'send_uncertain' });
    expect(await runGoalTurn(run(), node({ goals: [{ type: 'grow_followers' }] }), text('hi'))).toEqual({ outcome: 'handoff' });
    mocks.runFlowAiReply.mockResolvedValueOnce({ kind: 'unavailable', reason: 'session_closed' });
    expect(await runGoalTurn(run(), node({ goals: [{ type: 'grow_followers' }] }), text('hi'))).toEqual({ outcome: 'unavailable' });
  });
});

describe('tags the AI may take off (v3.4-b)', () => {
  const VIP = '99999999-9999-4999-8999-999999999991', TRIAL = '99999999-9999-4999-8999-999999999992';
  const CONTACT = '55555555-5555-4555-8555-555555555555';
  const marked = [{ id: VIP, when: 'the customer no longer wants offers' }, { id: TRIAL, when: 'the trial\nis over' }];
  const share = node({ goals: [{ type: 'share_link', url: 'https://shop.example/a' }] });
  /** The marked tags answer their own query; every other read finds nothing. */
  const contactHas = (tags: unknown[]) => mocks.queryRaw.mockImplementation((async (query: TemplateStringsArray) =>
    query.join('?').includes('ai_may_remove') ? tags : []) as never);
  const answered = () => mocks.runFlowAiReply.mockResolvedValue({ kind: 'answered', text: 'Sure.', whatsappMessageId: 'm', score: 1, citations: [] });
  beforeEach(() => { vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', 'true'); answered(); });
  afterEach(() => { vi.unstubAllEnvs(); mocks.queryRaw.mockImplementation(async () => []); mocks.runFlowAiReply.mockReset(); });

  it('keeps only known keys that are confident enough', () => {
    const pick = (remove_tags: unknown, confidence: unknown) => acceptTagRemovals({ remove_tags, confidence }, marked);
    expect(pick(['t1', 't2'], { t1: EXTRACTION_MIN_CONFIDENCE, t2: 0.79 })).toEqual([VIP]);
    expect(pick(['t3', VIP, 'vip', 't0', 7], { t3: 1, [VIP]: 1, vip: 1, t0: 1 })).toEqual([]);
    expect(pick(['t1'], {})).toEqual([]);
    expect(pick('t1', { t1: 1 })).toEqual([]);
    expect(acceptTagRemovals('not json', marked)).toEqual([]);
  });

  it('an answer with a broken tag list still gives the details', async () => {
    for (const remove_tags of [null, 't1', { t1: true }])
      expect(await acceptExtracted({ values: { name: 'Asha Rao' }, confidence: { name: 1 }, remove_tags }, ['name']), JSON.stringify(remove_tags))
        .toEqual({ values: { name: 'Asha Rao' }, refused: false });
  });

  it('asks about a marked tag also when no detail is missing, tells the model no id, and removes it as the AI', async () => {
    contactHas(marked);
    let stored: unknown;
    mocks.dispatchOnce.mockImplementationOnce(async (_a, _k, work) => { stored = await work(); return stored; });
    model({ remove_tags: ['t1', 't9'], confidence: { t1: 0.95, t9: 1 } });
    expect(await runGoalTurn(run(), share, text('please no more offers'))).toMatchObject({ outcome: 'continue' });
    expect(mocks.removeContactTag.mock.calls).toEqual([[expect.anything(), { accountId: ACCOUNT, contactId: CONTACT, tagId: VIP, byAi: true }]]);
    const prompt = mocks.generateReply.mock.calls[0][0].systemPrompt as string;
    expect(prompt).toContain('t1: the customer no longer wants offers; t2: the trial is over');
    expect(prompt).not.toContain(VIP);
    // The send record keeps the tag's id, never what was said: a repeated turn finishes the removal without asking again.
    expect(stored).toEqual({ fields: [], refused: false, tags: [VIP] });
    mocks.dispatchOnce.mockImplementationOnce(async () => stored);
    await runGoalTurn(run(), share, text('please no more offers'));
    expect(mocks.generateReply).toHaveBeenCalledTimes(1);
    expect(mocks.removeContactTag).toHaveBeenCalledTimes(2);
  });

  it('asks once for a detail and a tag together, and a refusal of nothing is none', async () => {
    contactHas(marked);
    model({ values: { name: 'Asha Rao' }, confidence: { name: 0.95, t2: 0.9 }, remove_tags: ['t2'] });
    expect(await runGoalTurn(run(), node({ goals: [{ type: 'capture_lead', fields: ['name'], on_refusal: 'handoff' }] }), text('Asha Rao, my trial ended')))
      .toMatchObject({ outcome: 'finished', vars: { ai_lead_name: 'Asha Rao' } });
    expect(mocks.removeContactTag).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tagId: TRIAL, byAi: true }));
    expect(mocks.generateReply).toHaveBeenCalledTimes(1);
    model({ refused: true });
    expect(await runGoalTurn(run(), share, text('no'))).toMatchObject({ outcome: 'continue' });
  });

  it('removes nothing on low confidence, and goes on when a removal fails', async () => {
    contactHas(marked);
    model({ remove_tags: ['t1'], confidence: { t1: 0.5 } });
    await runGoalTurn(run(), share, text('hm'));
    expect(mocks.removeContactTag).not.toHaveBeenCalled();
    mocks.removeContactTag.mockRejectedValueOnce(new Error('gone'));
    model({ remove_tags: ['t1', 't2'], confidence: { t1: 1, t2: 1 } });
    expect(await runGoalTurn(run(), share, text('stop both'))).toMatchObject({ outcome: 'continue' });
    expect(mocks.removeContactTag).toHaveBeenCalledTimes(2);
  });

  it('makes no extra call without a marked tag, and does not even look while the switch is off', async () => {
    contactHas([]);
    await runGoalTurn(run(), share, text('please no more offers'));
    vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', '1');
    contactHas(marked);
    mocks.queryRaw.mockClear();
    await runGoalTurn(run(), share, text('please no more offers'));
    expect(mocks.queryRaw.mock.calls.some((call) => String((call as unknown[])[0]).includes('ai_may_remove'))).toBe(false);
    expect(mocks.generateReply).not.toHaveBeenCalled();
    expect(mocks.removeContactTag).not.toHaveBeenCalled();
  });
});

describe('row 8: the AI step saves replies to fields', () => {
  const BUDGET = '77777777-7777-4777-8777-777777777777';
  const PLAN = '88888888-8888-4888-8888-888888888888';
  const fieldRows = [
    { id: BUDGET, name: 'Budget', field_type: 'number', field_options: null },
    { id: PLAN, name: 'Plan', field_type: 'choice', field_options: ['Basic', 'Pro'] },
  ];

  it('typedLeadValues keeps only values that fit a number, date or choice field', () => {
    const types = { [`custom:${BUDGET}`]: { field_type: 'number' }, [`custom:${PLAN}`]: { field_type: 'choice', field_options: ['Basic', 'Pro'] } };
    expect(typedLeadValues({ [`custom:${BUDGET}`]: 'about five grand', [`custom:${PLAN}`]: 'pro', name: 'Asha' }, types))
      .toEqual({ [`custom:${PLAN}`]: 'Pro', name: 'Asha' });
    expect(typedLeadValues({ [`custom:${BUDGET}`]: '+05000' }, types)).toEqual({ [`custom:${BUDGET}`]: '5000' });
    // A field this workspace does not know is checked as text, as before.
    expect(typedLeadValues({ 'custom:x': 'Pune' }, {})).toEqual({ 'custom:x': 'Pune' });
  });

  it('a step with tasks that save to fields (and no goals) extracts and writes them', async () => {
    model({ values: { name: 'Asha Rao' }, confidence: { name: 0.95 } });
    const result = await runGoalTurn(run(), node({ tasks: [{ text: 'Ask their name', save_to: { target: 'contact_field', key: 'name' } }] }),
      text('I am Asha Rao'));
    expect(mocks.writeContactField).toHaveBeenCalledWith(expect.anything(), ACCOUNT, '55555555-5555-4555-8555-555555555555', 'name', 'Asha Rao');
    expect(result).toMatchObject({ outcome: 'finished', vars: { ai_lead_name: 'Asha Rao' } });
  });

  it('never writes model output that does not fit the field type, and asks again', async () => {
    mocks.queryRaw.mockImplementation(async () => fieldRows);
    model({ values: { [`custom:${BUDGET}`]: 'not sure, maybe a lot', [`custom:${PLAN}`]: 'pro' },
      confidence: { [`custom:${BUDGET}`]: 0.99, [`custom:${PLAN}`]: 0.99 } });
    mocks.runFlowAiReply.mockResolvedValueOnce({ kind: 'answered', text: 'What budget do you have in mind?', whatsappMessageId: 'm', score: 1, citations: [] });
    const result = await runGoalTurn(run(), node({ tasks: [
      { text: 'Ask the budget', save_to: { target: 'custom_field', key: BUDGET } },
      { text: 'Ask the plan', save_to: { target: 'custom_field', key: PLAN } },
    ] }), text('pro plan, budget not sure'));
    expect(mocks.writeContactField).toHaveBeenCalledTimes(1);
    expect(mocks.writeContactField).toHaveBeenCalledWith(expect.anything(), ACCOUNT, expect.any(String), `custom:${PLAN}`, 'Pro');
    expect(result.outcome).toBe('continue');
    const vars = (result as { vars?: Record<string, string> }).vars ?? {};
    expect(Object.keys(vars).some((k) => k.includes('77777777'))).toBe(false);
    expect(Object.values(vars)).not.toContain('not sure, maybe a lot');
    // The model is told the shape the field takes.
    const prompt = mocks.generateReply.mock.calls[0][0].systemPrompt as string;
    expect(prompt).toContain('Budget (a number, digits only)');
    expect(prompt).toContain('Plan (exactly one of: Basic | Pro)');
    mocks.queryRaw.mockImplementation(async () => []);
  });
});
