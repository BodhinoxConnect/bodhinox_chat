// ca1-e the settings, profile and line routes with the library mocked: the switch (404 before the session is read), role, CSRF,
// permission, rate limit and body, in that order.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const LINE = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  role: 'admin', restricted: false, mutationOk: true, rateOk: true, steps: [] as string[],
  lib: { getVoiceSettings: vi.fn(), saveVoiceSettings: vi.fn(), getVoiceProfile: vi.fn(), saveVoiceProfile: vi.fn(), listVoiceLines: vi.fn(), updateVoiceLine: vi.fn(), getVoiceWords: vi.fn(), saveVoiceWords: vi.fn(), listWaitingCaptures: vi.fn(), countWaitingCaptures: vi.fn(),
    setVoiceLineRelease: vi.fn(), currentLineRequest: vi.fn(), requestVoiceLine: vi.fn(), cancelLineRequest: vi.fn(), getVoiceTerms: vi.fn(), acceptVoiceTerms: vi.fn(),
    listComplaints: vi.fn(), recordComplaint: vi.fn(), closeComplaint: vi.fn(),
    listDncEntries: vi.fn(), addCallToDnc: vi.fn(), addPhoneToDnc: vi.fn(), removeFromDnc: vi.fn() },
}));
vi.mock('@/lib/auth/account', async () => {
  const { AuthError, ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  return {
    requireRole: async (min: 'agent') => {
      h.steps.push(`role:${min}`);
      if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
      return { db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } };
    },
    toErrorResponse: (error: unknown) => Response.json({ error: 'x' }, { status: error instanceof AuthError ? error.status : 500 }),
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role }),
    assertMutation: async () => { h.steps.push('mutation'); if (!h.mutationOk) throw new ForbiddenError('Invalid request origin'); },
  };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return { requirePermission: async (_: unknown, name: string) => { h.steps.push(name); if (h.restricted) throw new ForbiddenError('Off'); } };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: async (key: string) => { h.steps.push(key); return { success: h.rateOk }; },
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/voice/settings', () => h.lib);
vi.mock('@/lib/voice/line-requests', () => ({ LINE_DOCUMENTS: ['gst', 'udyam', 'cin'], LINE_AREAS: ['022', '080'], currentLineRequest: h.lib.currentLineRequest,
  requestVoiceLine: h.lib.requestVoiceLine, cancelLineRequest: h.lib.cancelLineRequest }));
vi.mock('@/lib/voice/complaints', () => ({ COMPLAINT_KINDS: ['unwanted_call', 'other'], COMPLAINT_SOURCES: ['caller', 'other'], COMPLAINT_RESULTS: ['solved', 'not_true'],
  listComplaints: h.lib.listComplaints, recordComplaint: h.lib.recordComplaint, closeComplaint: h.lib.closeComplaint }));
vi.mock('@/lib/voice/dnc-list', () => ({ listDncEntries: h.lib.listDncEntries, addCallToDnc: h.lib.addCallToDnc, addPhoneToDnc: h.lib.addPhoneToDnc, removeFromDnc: h.lib.removeFromDnc }));
vi.mock('@/lib/voice/terms', () => ({ getVoiceTerms: h.lib.getVoiceTerms, acceptVoiceTerms: h.lib.acceptVoiceTerms }));
vi.mock('@/lib/voice/words', async (original) => ({ ...await original<typeof import('@/lib/voice/words')>(), getVoiceWords: h.lib.getVoiceWords, saveVoiceWords: h.lib.saveVoiceWords }));
vi.mock('@/lib/voice/captures', () => ({ listWaitingCaptures: h.lib.listWaitingCaptures, countWaitingCaptures: h.lib.countWaitingCaptures }));

import { PlanLimitError } from '@/lib/billing/entitlements';
import { GET as profileGET, PUT as profilePUT } from './agents/[id]/profile/route';
import { GET as capturesGET } from './captures/route';
import { PATCH as complaintPATCH } from './complaints/[id]/route';
import { GET as complaintsGET, POST as complaintsPOST } from './complaints/route';
import { DELETE as dncDELETE } from './dnc/[id]/route';
import { GET as dncGET, POST as dncPOST } from './dnc/route';
import { POST as releasePOST } from './lines/[id]/release/route';
import { PATCH as linePATCH } from './lines/[id]/route';
import { DELETE as requestDELETE } from './lines/requests/[id]/route';
import { POST as requestPOST } from './lines/requests/route';
import { GET as linesGET } from './lines/route';
import { GET as settingsGET, PUT as settingsPUT } from './settings/route';
import { GET as termsGET, POST as termsPOST } from './terms/route';
import { GET as wordsGET, PUT as wordsPUT } from './words/route';

const SETTINGS = { enabled: true, recording_mode: 'on', retention_days: 90, default_max_call_seconds: 300, consent_confirmed: true };
const PROFILE = { enabled: true, language: 'hi-IN', switch_languages: ['en-IN'], voice_name: null, speed: 1, formality: 'polite', greeting: 'Namaste', max_call_seconds: null };
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method: string, body?: unknown) =>
  new Request('http://localhost/api/voice/x', { method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
const saveSettings = (body: unknown = SETTINGS) => settingsPUT(request('PUT', body));
const saveProfile = (body: unknown = PROFILE, id = AGENT) => profilePUT(request('PUT', body), params(id));
const VERSION = '0123456789abcdef';
const WORDS = { words: [{ word: 'Asha Traders', say: { 'hi-IN': 'आशा ट्रेडर्स' } }], version: VERSION };
const saveWords = (body: unknown = WORDS) => wordsPUT(request('PUT', body));
const saveLine = (body: unknown = { label: 'Desk' }, id = LINE) => linePATCH(request('PATCH', body), params(id));

type Case = { name: string; run: () => Promise<Response>; role: 'agent' | 'admin'; changes: boolean; permission: string; lib: keyof typeof h.lib };
const routes: Case[] = [
  { name: 'settings GET', run: () => settingsGET(request('GET')), role: 'admin', changes: false, permission: 'voice.settings', lib: 'getVoiceSettings' },
  { name: 'settings PUT', run: () => saveSettings(), role: 'admin', changes: true, permission: 'voice.settings', lib: 'saveVoiceSettings' },
  { name: 'profile GET', run: () => profileGET(request('GET'), params(AGENT)), role: 'agent', changes: false, permission: 'voice.use', lib: 'getVoiceProfile' },
  { name: 'profile PUT', run: () => saveProfile(), role: 'admin', changes: true, permission: 'voice.settings', lib: 'saveVoiceProfile' },
  { name: 'lines GET', run: () => linesGET(request('GET')), role: 'admin', changes: false, permission: 'voice.settings', lib: 'listVoiceLines' },
  { name: 'line PATCH', run: () => saveLine(), role: 'admin', changes: true, permission: 'voice.settings', lib: 'updateVoiceLine' },
  { name: 'words GET', run: () => wordsGET(request('GET')), role: 'admin', changes: false, permission: 'voice.settings', lib: 'getVoiceWords' },
  { name: 'words PUT', run: () => saveWords(), role: 'admin', changes: true, permission: 'voice.settings', lib: 'saveVoiceWords' },
];
// ca3-b: the switch of its own, and 'owner' for giving a number back.
const REQUEST = { label: 'Front desk', legal_name: 'Asha Traders', document_type: 'gst', area: '022', emergency_ack: true, not_regulated: true };
const askLine = (body: unknown = REQUEST) => requestPOST(request('POST', body));
const release = (body: unknown = { last4: '4321' }, id = LINE) => releasePOST(request('POST', body), params(id));
const acceptTerms = (body: unknown = { version: '2027-01' }) => termsPOST(request('POST', body));
const complain = (body: unknown = { kind: 'unwanted_call', source: 'caller', call_id: LINE }) => complaintsPOST(request('POST', body));
const close = (body: unknown = { result: 'solved' }, id = LINE) => complaintPATCH(request('PATCH', body), params(id));
const complaints = (query = '') => complaintsGET(new Request(`http://localhost/api/voice/complaints${query}`));
const listNumber = (body: unknown = { call_id: LINE }) => dncPOST(request('POST', body));
const unlist = (body: unknown = { asked_again: true }, id = LINE) => dncDELETE(request('DELETE', body), params(id));
const dnc = (query = '') => dncGET(new Request(`http://localhost/api/voice/dnc${query}`));
const lineRoutes = [
  { name: 'request POST', run: () => askLine(), role: 'admin', below: 'agent', status: 201, lib: 'requestVoiceLine' },
  { name: 'request DELETE', run: () => requestDELETE(request('DELETE'), params(LINE)), role: 'admin', below: 'agent', status: 200, lib: 'cancelLineRequest' },
  { name: 'release POST', run: () => release(), role: 'owner', below: 'admin', status: 200, lib: 'setVoiceLineRelease' },
  { name: 'terms POST (ca3-d1)', run: () => acceptTerms(), role: 'owner', below: 'admin', status: 200, lib: 'acceptVoiceTerms' },
  { name: 'complaints POST (ca3-d1)', run: () => complain(), role: 'admin', below: 'agent', status: 201, lib: 'recordComplaint' },
  { name: 'complaint PATCH (ca3-d1)', run: () => close(), role: 'admin', below: 'agent', status: 200, lib: 'closeComplaint' },
  { name: 'do-not-call DELETE (ca3-d1)', run: () => unlist(), role: 'admin', below: 'agent', status: 200, lib: 'removeFromDnc' },
] as const;
const untouched = () => { for (const fn of Object.values(h.lib)) expect(fn).not.toHaveBeenCalled(); };

beforeEach(() => {
  vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
  vi.stubEnv('VOICE_LINES_ENABLED', '');
  Object.assign(h, { role: 'admin', restricted: false, mutationOk: true, rateOk: true, steps: [] });
  for (const fn of Object.values(h.lib)) fn.mockReset().mockResolvedValue({ ok: 1 });
});

describe.each(routes)('$name', ({ run, role, changes, permission, lib }) => {
  it('answers 404 before the session is read while the switch is off', async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', '');
    expect((await run()).status).toBe(404);
    expect(h.steps).toEqual([]);
    untouched();
  });

  it('checks role, origin, permission and rate limit in this order, then works for the member of the session', async () => {
    const response = await run();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(h.steps.slice(0, -1)).toEqual([`role:${role}`, ...(changes ? ['mutation'] : []), permission]);
    expect(h.steps.at(-1)).toMatch(new RegExp(`^voice:.+:${USER}$`));
    expect(h.lib[lib].mock.calls[0][0]).toEqual({ accountId: ACCOUNT, userId: USER, role: 'admin' });
  });

  it('refuses a lower role, a role without the permission, too many requests and a forged request', async () => {
    h.role = role === 'admin' ? 'agent' : 'viewer';
    expect((await run()).status).toBe(403);
    h.role = 'admin'; h.restricted = true;
    expect((await run()).status).toBe(403);
    h.restricted = false; h.rateOk = false;
    expect((await run()).status).toBe(429);
    h.rateOk = true; h.mutationOk = false;
    expect((await run()).status).toBe(changes ? 403 : 200);
    if (changes) untouched();
  });
});

describe.each(lineRoutes)('$name (ca3-b)', ({ run, role, below, status, lib }) => {
  beforeEach(() => { vi.stubEnv('VOICE_LINES_ENABLED', 'true'); h.role = role; });

  it('answers 404 before the session is read unless both switches are on', async () => {
    for (const [agent, lines] of [['true', ''], ['', 'true'], ['', '']]) {
      vi.stubEnv('VOICE_AGENT_ENABLED', agent);
      vi.stubEnv('VOICE_LINES_ENABLED', lines);
      expect((await run()).status).toBe(404);
    }
    expect(h.steps).toEqual([]);
    untouched();
  });

  it('checks role, origin, permission and rate limit in this order, and each refusal comes before any change', async () => {
    const response = await run();
    expect([response.status, response.headers.get('cache-control')]).toEqual([status, 'private, no-store']);
    expect(h.steps).toEqual([`role:${role}`, 'mutation', 'voice.settings', expect.stringMatching(new RegExp(`^voice:line-.+:${USER}$`))]);
    expect(h.lib[lib].mock.calls[0][0]).toEqual({ accountId: ACCOUNT, userId: USER, role });
    h.lib[lib].mockClear();
    for (const [change, code] of [[{ role: below }, 403], [{ mutationOk: false }, 403], [{ restricted: true }, 403], [{ rateOk: false }, 429]] as const) {
      Object.assign(h, { role, restricted: false, mutationOk: true, rateOk: true }, change);
      expect((await run()).status, JSON.stringify(change)).toBe(code);
    }
    untouched();
  });
});

describe('waiting captures of one contact (ca2-e)', () => {
  const get = (query: string) => capturesGET(new Request(`http://localhost/api/voice/captures${query}`));
  beforeEach(() => { vi.stubEnv('VOICE_CAPTURE_ENABLED', 'true'); });

  it('counts under its own rate limit, apart from the list, with the same checks', async () => {
    expect([(await get(`?contact_id=${AGENT}`)).status, (await get(`?contact_id=${AGENT}&count=1`)).status]).toEqual([200, 200]);
    expect(h.steps).toEqual(['role:agent', 'voice.review', `voice:captures:${USER}`, 'role:agent', 'voice.review', `voice:captures-count:${USER}`]);
    expect([h.lib.listWaitingCaptures.mock.calls[0].slice(1), h.lib.countWaitingCaptures.mock.calls[0].slice(1)]).toEqual([[0, AGENT], [AGENT]]);
  });

  it.each(['?contact_id=x', '?contact_id=', '?count=2', '?page=-1&count=1'])('refuses %s', async (query) => {
    const response = await get(query);
    expect([response.status, (await response.json()).code]).toEqual([400, 'invalid']);
    untouched();
  });
});

describe('bodies', () => {
  it.each([
    ['no JSON', '{'], ['a missing field', { ...SETTINGS, consent_confirmed: undefined }], ['an unknown field', { ...SETTINGS, account_id: ACCOUNT }],
    ['6 days', { ...SETTINGS, retention_days: 6 }], ['366 days', { ...SETTINGS, retention_days: 366 }], ['half a day', { ...SETTINGS, retention_days: 7.5 }],
    ['30 seconds', { ...SETTINGS, default_max_call_seconds: 30 }], ['16 minutes', { ...SETTINGS, default_max_call_seconds: 960 }],
    ['part of a minute', { ...SETTINGS, default_max_call_seconds: 90 }], ['another mode', { ...SETTINGS, recording_mode: 'ask' }],
  ])('settings refuse %s', async (_name, body) => {
    const response = await saveSettings(body);
    expect([response.status, (await response.json()).code]).toEqual([400, 'invalid']);
    untouched();
  });

  it.each([
    ['a language that is not offered', { ...PROFILE, language: 'ta-IN' }], ['switching to one', { ...PROFILE, switch_languages: ['ta-IN'] }],
    ['the main language twice', { ...PROFILE, switch_languages: ['hi-IN'] }], ['a language twice', { ...PROFILE, switch_languages: ['en-IN', 'en-IN'] }],
    ['a long greeting', { ...PROFILE, greeting: 'x'.repeat(301) }], ['a NUL', { ...PROFILE, greeting: 'a\0b' }],
    ['another style', { ...PROFILE, formality: 'rude' }], ['16 minutes', { ...PROFILE, max_call_seconds: 960 }], ['an unknown field', { ...PROFILE, agent_id: AGENT }],
  ])('a profile refuses %s', async (_name, body) => {
    const response = await saveProfile(body);
    expect([response.status, (await response.json()).code]).toEqual([400, 'invalid']);
    untouched();
  });

  it.each([
    ['no list', { version: VERSION }], ['no version', { words: WORDS.words }], ['no real version', { ...WORDS, version: '' }], ['an unknown field', { ...WORDS, account_id: ACCOUNT }], ['an unknown field of a name', { ...WORDS, words: [{ ...WORDS.words[0], id: 1 }] }],
    ['a name without say', { ...WORDS, words: [{ word: 'Asha' }] }], ['a language that is not offered', { ...WORDS, words: [{ word: 'Asha', say: { 'ta-IN': 'ஆஷா' } }] }],
    ['31 names', { ...WORDS, words: Array.from({ length: 31 }, (_, i) => ({ word: `Name ${i}`, say: {} })) }],
  ])('names refuse %s', async (_name, body) => {
    const response = await saveWords(body);
    expect([response.status, (await response.json()).code]).toEqual([400, 'invalid']);
    untouched();
  });

  it('says which name is wrong without repeating it, stores tidy names, and answers 409 before the settings exist', async () => {
    const refused = await saveWords({ ...WORDS, words: [...WORDS.words, { word: 'Asha AI', say: {} }] });
    expect([refused.status, await refused.json()]).toEqual([400, { error: 'word_protected', code: 'word_protected', index: 1, field: 'word' }]);
    untouched();
    await saveWords({ ...WORDS, words: [{ word: '  Asha ', say: { 'hi-IN': ' ' } }, { word: 'Ravi', say: {} }] });
    expect(h.lib.saveVoiceWords.mock.calls[0].slice(1)).toEqual([[{ word: 'Asha', say: {} }, { word: 'Ravi', say: {} }], VERSION]);
    h.lib.saveVoiceWords.mockResolvedValueOnce(null);
    const early = await saveWords();
    expect([early.status, (await early.json()).code]).toEqual([409, 'voice_not_set_up']);
  });

  it('counts a greeting in characters, trims it, and stores an empty one as none', async () => {
    await saveProfile({ ...PROFILE, greeting: `  ${'🙏'.repeat(300)} ` });
    await saveProfile({ ...PROFILE, greeting: '   ' });
    expect(h.lib.saveVoiceProfile.mock.calls.map((call) => call[2].greeting)).toEqual(['🙏'.repeat(300), null]);
  });

  it.each([
    ['nothing', {}], ['a number', { label: 'x', phone_number: '919876543210' }], ['a status', { status: 'active' }], ['a trunk', { sip_trunk_id: 'ST_x' }],
    ['an empty label', { label: '  ' }], ['a long label', { label: 'x'.repeat(81) }], ['an agent that is not an id', { agent_id: 'legacy' }],
  ])('a line refuses %s', async (_name, body) => {
    const response = await saveLine(body);
    expect([response.status, (await response.json()).code]).toEqual([400, 'invalid']);
    untouched();
  });

  it.each([['a fallback', { fallback: 'message' }], ['a number', { label: 'x', forward_number: '9876543210' }]])('a line takes %s only while numbers for other workspaces are on (ca3-b)', async (_name, body) => {
    const off = await saveLine(body);
    expect([off.status, (await off.json()).code]).toEqual([400, 'invalid']);
    untouched();
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    expect((await saveLine(body)).status).toBe(200);
    expect(h.lib.updateVoiceLine.mock.calls[0][2]).toEqual(body);
  });

  it.each([
    ['nothing', {}], ['a tested number', { forward_allowed_number: '919876543210' }], ['another fallback', { fallback: 'voicemail' }], ['a rent date', { rent_paid_to: '2030-01-01' }],
    ['a wish to give it back', { release_requested_at: null }], ['a number that is no text', { forward_number: 9876543210 }],
  ])('a line refuses %s with the switch on too', async (_name, body) => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    const response = await saveLine(body);
    expect([response.status, (await response.json()).code]).toEqual([400, 'invalid']);
    untouched();
  });

  it.each([
    ['no word on emergency calls', { ...REQUEST, emergency_ack: undefined }], ['a no to it', { ...REQUEST, emergency_ack: false }],
    ['no word on the sector', { ...REQUEST, not_regulated: undefined }], ['a business in a regulated sector', { ...REQUEST, not_regulated: false }], ['another document', { ...REQUEST, document_type: 'passport' }],
    ['another area', { ...REQUEST, area: '011' }], ['no name', { ...REQUEST, legal_name: ' ' }], ['a long name', { ...REQUEST, legal_name: 'x'.repeat(201) }],
    ['a long label', { ...REQUEST, label: 'x'.repeat(81) }], ['a line break', { ...REQUEST, legal_name: 'Asha\nTraders' }], ['a status', { ...REQUEST, status: 'approved' }], ['no JSON', '{'],
  ])('a request refuses %s', async (_name, body) => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    const response = await askLine(body);
    expect([response.status, (await response.json()).code]).toEqual([400, 'invalid']);
    untouched();
  });

  it('names staff read take no hidden characters, and need a letter or a digit; the joiners of Indian scripts stay (ca3-b)', async () => {
    const bad = ['\u200B', '\u2060', '\uFEFF', '\u202A', '\u202E', '\u2066', '\u2069', '\u200F', '\u2028', '\u2029', '\n'].map((hidden) => `As${hidden}ha`).concat('\u200D', '\u3164', '--');
    // As before while the switch is off.
    for (const label of bad) expect((await saveLine({ label })).status).toBe(200);
    h.lib.updateVoiceLine.mockClear();
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    for (const text of bad) for (const answer of [await saveLine({ label: text }), await askLine({ ...REQUEST, label: text }), await askLine({ ...REQUEST, legal_name: text })])
      expect(answer.status, JSON.stringify(text)).toBe(400);
    untouched();
    for (const text of ['क्\u200Dष ट्रेडर्स', 'క్\u200Cష', '2']) for (const answer of [await saveLine({ label: text }), await askLine({ ...REQUEST, label: text, legal_name: text })])
      expect(answer.status, text).toBeLessThan(300);
  });

  it('a request is stored tidy, without an area when none is wished', async () => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    await askLine({ ...REQUEST, label: ' Desk ', area: undefined });
    expect(h.lib.requestVoiceLine.mock.calls[0][1]).toEqual({ label: 'Desk', legal_name: 'Asha Traders', document_type: 'gst', area: null });
  });

  it('the calling terms (ca3-d1): an admin reads them, only with both switches on; accepting takes one version and nothing else', async () => {
    expect((await termsGET(request('GET'))).status).toBe(404);
    expect(h.steps).toEqual([]);
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    const read = await termsGET(request('GET'));
    expect([read.status, await read.json(), read.headers.get('cache-control')]).toEqual([200, { terms: { ok: 1 } }, 'private, no-store']);
    expect(h.steps).toEqual(['role:admin', 'voice.settings', `voice:line-terms-read:${USER}`]);
    h.role = 'agent';
    expect((await termsGET(request('GET'))).status).toBe(403);
    h.role = 'owner';
    for (const body of [{}, { version: '' }, { version: 1 }, { version: 'x'.repeat(41) }, { version: '2027-01', accepted_by: USER }, '{']) expect((await acceptTerms(body)).status, JSON.stringify(body)).toBe(400);
    expect(h.lib.acceptVoiceTerms).not.toHaveBeenCalled();
    await acceptTerms();
    expect(h.lib.acceptVoiceTerms.mock.calls[0][1]).toBe('2027-01');
  });

  it('complaints (ca3-d1): an admin reads them by page, only with both switches on; the bodies take codes and nothing else', async () => {
    expect((await complaints()).status).toBe(404);
    expect(h.steps).toEqual([]);
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    const read = await complaints();
    expect([read.status, read.headers.get('cache-control')]).toEqual([200, 'private, no-store']);
    expect(h.steps).toEqual(['role:admin', 'voice.settings', `voice:line-complaints-read:${USER}`]);
    await complaints('?page=3');
    expect(h.lib.listComplaints.mock.calls.map((call) => call[1])).toEqual([0, 3]);
    for (const page of ['-1', '1.5', '', '10000', 'x']) expect((await complaints(`?page=${page}`)).status, page).toBe(400);
    const full = { kind: 'other', source: 'caller', call_id: LINE };
    for (const body of [{}, { ...full, kind: 'rude' }, { ...full, source: undefined }, { ...full, call_id: '919800000001' }, { ...full, text: 'He phoned me' }, { ...full, phone: '919800000001' }, { ...full, by_staff: true }, '{'])
      expect((await complain(body)).status, JSON.stringify(body)).toBe(400);
    for (const body of [{}, { result: 'gone' }, { result: null }, { result: 'solved', note: 'x' }, '{']) expect((await close(body)).status, JSON.stringify(body)).toBe(400);
    expect((await close(undefined, 'x')).status).toBe(404);
    expect([h.lib.recordComplaint.mock.calls, h.lib.closeComplaint.mock.calls]).toEqual([[], []]);
    await complain({ kind: 'other', source: 'caller' });
    expect(h.lib.recordComplaint.mock.calls[0][1]).toEqual({ kind: 'other', source: 'caller', call_id: null });
    h.role = 'agent';
    expect((await complaints()).status).toBe(403);
  });

  it('the do-not-call list (ca3-d1): 404 before the session is read unless both switches are on', async () => {
    for (const [agent, lines] of [['true', ''], ['', 'true']]) {
      vi.stubEnv('VOICE_AGENT_ENABLED', agent);
      vi.stubEnv('VOICE_LINES_ENABLED', lines);
      for (const response of [await dnc(), await listNumber()]) expect(response.status).toBe(404);
    }
    expect(h.steps).toEqual([]);
    untouched();
  });

  it('the do-not-call list (ca3-d1): an admin reads it by page; a call and a typed number have each their own permission, asked before any change', async () => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    const read = await dnc('?page=3');
    expect([read.status, read.headers.get('cache-control')]).toEqual([200, 'private, no-store']);
    expect(h.steps).toEqual(['role:admin', 'voice.settings', `voice:line-dnc-read:${USER}`]);
    expect(h.lib.listDncEntries.mock.calls[0]).toEqual([{ accountId: ACCOUNT, userId: USER, role: 'admin' }, 3]);
    for (const page of ['-1', '1.5', '', '10000', 'x']) expect((await dnc(`?page=${page}`)).status, page).toBe(400);
    h.lib.addCallToDnc.mockResolvedValue('listed_contact');
    for (const [body, permission, lib, value] of [[{ call_id: LINE }, 'voice.use', 'addCallToDnc', LINE], [{ phone: ' +91 98000 00001 ' }, 'voice.settings', 'addPhoneToDnc', '+91 98000 00001']] as const) {
      h.steps = [];
      const response = await listNumber(body);
      expect([response.status, await response.json(), response.headers.get('cache-control')]).toEqual([200, { do_not_call: 'call_id' in body ? 'listed_contact' : 'listed' }, 'private, no-store']);
      expect(h.steps).toEqual(['role:agent', 'mutation', `voice:line-dnc:${USER}`, permission]);
      expect(h.lib[lib].mock.calls).toEqual([[{ accountId: ACCOUNT, userId: USER, role: 'admin' }, value]]);
      h.lib[lib].mockClear();
      for (const [change, code] of [[{ role: 'viewer' }, 403], [{ mutationOk: false }, 403], [{ restricted: true }, 403], [{ rateOk: false }, 429]] as const) {
        Object.assign(h, { role: 'admin', restricted: false, mutationOk: true, rateOk: true }, change);
        expect((await listNumber(body)).status, JSON.stringify(change)).toBe(code);
      }
      Object.assign(h, { role: 'admin', restricted: false, mutationOk: true, rateOk: true });
    }
    for (const body of [{}, { call_id: LINE, phone: '+919800000001' }, { call_id: '919800000001' }, { phone: '' }, { phone: 'x'.repeat(41) }, { phone: '+919800000001', source: 'voice' }, '{'])
      expect((await listNumber(body)).status, JSON.stringify(body)).toBe(400);
    for (const body of [{}, { asked_again: false }, { asked_again: true, phone: '+919800000001' }, '{']) expect((await unlist(body)).status, JSON.stringify(body)).toBe(400);
    expect((await unlist(undefined, 'x')).status).toBe(404);
    expect([h.lib.addCallToDnc.mock.calls, h.lib.addPhoneToDnc.mock.calls, h.lib.removeFromDnc.mock.calls]).toEqual([[], [], []]);
  });

  it('giving back takes 4 digits or a cancel, never both', async () => {
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    h.role = 'owner';
    for (const body of [{}, { last4: '321' }, { last4: 4321 }, { last4: '4321', cancel: true }, { cancel: false }, '{']) expect((await release(body)).status, JSON.stringify(body)).toBe(400);
    expect((await release(undefined, 'nope')).status).toBe(404);
    untouched();
    for (const body of [{ last4: '0321' }, { cancel: true }]) expect((await release(body)).status).toBe(200);
    expect(h.lib.setVoiceLineRelease.mock.calls.map((call) => call.slice(1))).toEqual([[LINE, '0321'], [LINE, null]]);
  });

  it('a line takes a label, an agent, or no agent', async () => {
    for (const body of [{ label: ' Desk ' }, { agent_id: AGENT.toUpperCase() }, { agent_id: null }]) expect((await saveLine(body)).status).toBe(200);
    expect(h.lib.updateVoiceLine.mock.calls.map((call) => call[2])).toEqual([{ label: 'Desk' }, { agent_id: AGENT }, { agent_id: null }]);
  });

  it('answers 404 for a path that is not an id, and passes on refusals as codes', async () => {
    expect((await saveLine({ label: 'x' }, 'nope')).status).toBe(404);
    expect((await saveProfile(PROFILE, 'legacy')).status).toBe(404);
    expect((await profileGET(request('GET'), params('legacy'))).status).toBe(404);
    untouched();
    h.lib.saveVoiceSettings.mockRejectedValueOnce(Object.assign(new Error('consent_required'), { code: 'consent_required', status: 400 }));
    const consent = await saveSettings();
    expect([consent.status, await consent.json()]).toEqual([400, { error: 'consent_required', code: 'consent_required' }]);
    h.lib.saveVoiceSettings.mockRejectedValueOnce(new PlanLimitError('Upgrade'));
    const plan = await saveSettings();
    expect([plan.status, (await plan.json()).code]).toEqual([402, 'plan_required']);
  });
});
