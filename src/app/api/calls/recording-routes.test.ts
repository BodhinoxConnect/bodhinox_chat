// v2.0-e call recording routes with the library mocked: the switch gate (404 before any session read), roles, permission,
// CSRF, rate limits, bodies and headers, byte ranges and the playback audit.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CALL = '33333333-3333-4333-8333-333333333333';
const REC = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  role: 'agent', restricted: false, mutationOk: true, rateOk: true, limits: [] as string[],
  requireRole: vi.fn(), requirePermission: vi.fn(), range: vi.fn(),
  lib: {
    startRecording: vi.fn(), storeChunk: vi.fn(), completeRecording: vi.fn(), openRecording: vi.fn(), auditPlayback: vi.fn(),
    deleteRecording: vi.fn(), getRecordingSettings: vi.fn(), saveRecordingSettings: vi.fn(),
  },
}));
vi.mock('@/lib/auth/account', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  h.requireRole.mockImplementation(async (min: 'agent') => {
    if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
    return { db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } };
  });
  return {
    requireRole: h.requireRole, getCurrentAccount: h.requireRole,
    toErrorResponse: (error: { status?: number; message?: string }) => Response.json({ error: error.message }, { status: error.status ?? 500 }),
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  return {
    requireSession: async () => ({ userId: USER, accountId: ACCOUNT, role: h.role }),
    assertMutation: async () => { if (!h.mutationOk) throw new ForbiddenError('Invalid request origin'); },
  };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  h.requirePermission.mockImplementation(async () => { if (h.restricted) throw new ForbiddenError('Off for your role'); });
  return { requirePermission: h.requirePermission };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: {} },
  checkRateLimit: async (key: string) => { h.limits.push(key); return { success: h.rateOk }; },
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/storage/server', () => ({ getPrivateObjectRange: h.range }));
vi.mock('@/lib/calls/transcript-flag', () => ({ callTranscriptsConfigured: vi.fn(() => false) }));
vi.mock('@/lib/calls/recordings', () => {
  class RecordingError extends Error {
    constructor(public code: string, public status: number, public next?: number) { super(code); }
  }
  return { RecordingError, ...h.lib };
});

import { MAX_CHUNK_BYTES } from '@/lib/calls/recording-limits';
import { RecordingError } from '@/lib/calls/recordings';
import { callTranscriptsConfigured } from '@/lib/calls/transcript-flag';
import { callRecordingKey } from '@/lib/storage/policy';
import { parseByteRange } from '@/lib/media/byte-range';
import { PUT as chunkPUT } from './[id]/recording/chunks/[index]/route';
import { POST as completePOST } from './[id]/recording/complete/route';
import { DELETE, GET, POST } from './[id]/recording/route';
import { GET as settingsGET, PUT as settingsPUT } from './recording-settings/route';

const params = (id = CALL) => ({ params: Promise.resolve({ id }) });
const request = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/calls/x', { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
const start = (body: unknown = { mime_type: 'audio/webm' }, id = CALL) => POST(request('POST', body), params(id));
const play = (headers: Record<string, string> = {}) => GET(request('GET', undefined, headers), params());
const complete = (body: unknown = {}) => completePOST(request('POST', body), params());
const chunk = (options: { index?: string; size?: number; length?: string | null; type?: string; id?: string } = {}) => {
  const bytes = new Uint8Array(options.size ?? 4).fill(7);
  const headers: Record<string, string> = { 'content-type': options.type ?? 'application/octet-stream' };
  if (options.length !== null) headers['content-length'] = options.length ?? String(bytes.length);
  return chunkPUT(new Request('http://localhost/x', { method: 'PUT', headers, body: bytes }),
    { params: Promise.resolve({ id: options.id ?? CALL, index: options.index ?? '0' }) });
};
const SETTINGS = { mode: 'all', retention_days: 30, consent_confirmed: true, notice_enabled: false, notice_text: null };
const save = (body: unknown = SETTINGS) => settingsPUT(request('PUT', body));
const remove = () => DELETE(request('DELETE'), params());
const routes: [string, () => Promise<Response>, 'agent' | 'admin', 'mutation' | 'read', string][] = [
  ['start', () => start(), 'agent', 'mutation', 'calls.use'], ['chunk', () => chunk(), 'agent', 'mutation', 'calls.use'],
  ['complete', () => complete(), 'agent', 'mutation', 'calls.use'], ['play', () => play(), 'agent', 'read', 'calls.use'],
  ['delete', remove, 'admin', 'mutation', 'calls.settings'], ['settings GET', settingsGET, 'admin', 'read', 'calls.settings'],
  ['settings PUT', () => save(), 'admin', 'mutation', 'calls.settings'],
];
const untouched = () => { for (const fn of Object.values(h.lib)) expect(fn).not.toHaveBeenCalled(); };

beforeEach(() => {
  process.env.WHATSAPP_CALLING_ENABLED = 'true';
  process.env.WHATSAPP_CALL_RECORDING_ENABLED = 'true';
  Object.assign(h, { role: 'admin', restricted: false, mutationOk: true, rateOk: true, limits: [] });
  for (const fn of Object.values(h.lib)) fn.mockReset();
  h.requireRole.mockClear(); h.requirePermission.mockClear(); h.range.mockReset();
  h.lib.startRecording.mockResolvedValue({ recording: true, recording_id: REC, chunk_ms: 5000, bitrate: 32000 });
  h.lib.storeChunk.mockResolvedValue({ stored: true, next: 1 });
  h.lib.completeRecording.mockResolvedValue({ status: 'processing' });
  h.lib.openRecording.mockResolvedValue({ id: REC, mime_type: 'audio/webm', byte_size: 100 });
  h.lib.getRecordingSettings.mockResolvedValue({ mode: 'off' });
  h.lib.saveRecordingSettings.mockResolvedValue({ mode: 'all' });
  h.range.mockImplementation(async (_key: string, range?: { start: number; end: number }) => {
    const size = range ? range.end - range.start + 1 : 100;
    return { body: new Response(new Uint8Array(size)).body, length: size, total: 100, contentRange: range && `bytes ${range.start}-${range.end}/100` };
  });
});
afterEach(() => { delete process.env.WHATSAPP_CALLING_ENABLED; delete process.env.WHATSAPP_CALL_RECORDING_ENABLED; });

describe('access', () => {
  it.each(routes)('%s answers 404 before the session is read while either switch is off', async (_name, run) => {
    for (const off of ['WHATSAPP_CALL_RECORDING_ENABLED', 'WHATSAPP_CALLING_ENABLED']) {
      process.env.WHATSAPP_CALLING_ENABLED = process.env.WHATSAPP_CALL_RECORDING_ENABLED = 'true';
      delete process.env[off];
      expect((await run()).status).toBe(404);
    }
    expect(h.requireRole).not.toHaveBeenCalled();
    untouched();
  });
  it.each(routes)('%s needs its role, permission, rate limit and (for a change) a same-origin request', async (name, run, role, kind, permission) => {
    h.role = role === 'admin' ? 'agent' : 'viewer';
    expect((await run()).status).toBe(403);
    h.role = role;
    h.restricted = true;
    expect((await run()).status).toBe(403);
    expect(h.requirePermission).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: ACCOUNT }), permission);
    h.restricted = false;
    if (kind === 'mutation') {
      h.mutationOk = false;
      expect((await run()).status).toBe(403);
      h.mutationOk = true;
    }
    if (name !== 'settings GET') {
      h.rateOk = false;
      expect((await run()).status).toBe(429);
      h.rateOk = true;
    }
    untouched();
    const response = await run();
    expect(response.status).toBeLessThan(300);
    expect(response.headers.get('cache-control')).toMatch(/private.*no-store|no-store.*private/);
  });
});

describe('recording a call', () => {
  it('starts with a known audio type only and passes the reason through', async () => {
    expect((await start()).status).toBe(201);
    expect(h.lib.startRecording).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' }, CALL, { mimeType: 'audio/webm', manual: false });
    h.lib.startRecording.mockResolvedValue({ recording: false, reason: 'ask' });
    const asked = await start();
    expect([asked.status, await asked.json()]).toEqual([200, { recording: false, reason: 'ask' }]);
    h.lib.startRecording.mockClear();
    for (const body of [null, {}, { mime_type: 'audio/ogg' }, { mime_type: 'audio/webm', extra: 1 }]) expect((await start(body)).status).toBe(400);
    expect((await start(undefined, 'not-an-id')).status).toBe(404);
    expect(h.lib.startRecording).not.toHaveBeenCalled();
    h.lib.startRecording.mockRejectedValue(new RecordingError('storage_unavailable', 503));
    const off = await start();
    expect([off.status, (await off.json()).code]).toEqual([503, 'storage_unavailable']);
  });
  it('takes one bounded chunk with its own rate limit', async () => {
    expect(await (await chunk({ index: '12' })).json()).toEqual({ stored: true, next: 1 });
    expect(h.lib.storeChunk.mock.calls[0].slice(1, 3)).toEqual([CALL, 12]);
    expect(h.lib.storeChunk.mock.calls[0][3]).toHaveLength(4);
    expect(h.limits).toEqual([`calls:recording-chunk:${USER}`]);
    h.lib.storeChunk.mockClear();
    for (const [options, status] of [
      [{ index: 'x' }, 400], [{ index: '-1' }, 400], [{ index: '12345' }, 400], [{ type: 'audio/webm' }, 400], [{ id: 'bad' }, 404],
      [{ length: null }, 413], [{ length: 'ten' }, 413], [{ length: String(MAX_CHUNK_BYTES + 1) }, 413],
      // A body larger than the length it claims.
      [{ size: MAX_CHUNK_BYTES + 1, length: '4' }, 413],
    ] as const) expect((await chunk(options)).status, JSON.stringify(options)).toBe(status);
    expect(h.lib.storeChunk).not.toHaveBeenCalled();
    h.lib.storeChunk.mockRejectedValue(new RecordingError('out_of_order', 409, 3));
    const order = await chunk();
    expect([order.status, await order.json()]).toEqual([409, { error: 'out_of_order', code: 'out_of_order', next: 3 }]);
  });
  it('completes with an optional partial mark', async () => {
    expect(await (await complete({ partial: true })).json()).toEqual({ status: 'processing' });
    expect(h.lib.completeRecording.mock.calls[0][2]).toEqual({ partial: true });
    expect((await complete({ partial: 'yes' })).status).toBe(400);
  });
});

describe('playback', () => {
  it('serves the whole file privately and audits it', async () => {
    const response = await play();
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'audio/webm', 'content-length': '100', 'accept-ranges': 'bytes', 'content-disposition': 'inline', 'x-content-type-options': 'nosniff',
    });
    expect(response.headers.get('location')).toBeNull();
    expect(h.range.mock.calls[0][0]).toBe(callRecordingKey(ACCOUNT, REC));
    expect(h.lib.auditPlayback).toHaveBeenCalledTimes(1);
  });
  it('serves one byte range and audits every one, wherever it starts', async () => {
    const first = await play({ range: 'bytes=0-' });
    expect([first.status, first.headers.get('content-range')]).toEqual([206, 'bytes 0-99/100']);
    const later = await play({ range: 'bytes=50-59' });
    expect([later.status, later.headers.get('content-range'), later.headers.get('content-length')]).toEqual([206, 'bytes 50-59/100', '10']);
    expect(h.lib.auditPlayback).toHaveBeenCalledTimes(2);
    // Skipping byte 0 must not fetch nearly the whole recording unseen.
    expect((await play({ range: 'bytes=1-' })).status).toBe(206);
    expect(h.lib.auditPlayback).toHaveBeenCalledTimes(3);
    const beyond = await play({ range: 'bytes=100-' });
    expect([beyond.status, beyond.headers.get('content-range')]).toEqual([416, 'bytes */100']);
    expect(h.lib.auditPlayback).toHaveBeenCalledTimes(3);
  });
  it('reads a range header strictly', () => {
    expect(parseByteRange('bytes=10-500', 100)).toEqual({ start: 10, end: 99 });
    for (const header of [null, '', 'bytes=-5', 'bytes=0-1,5-6', 'items=0-1', 'bytes=9-3', 'bytes=a-b']) expect(parseByteRange(header, 100), String(header)).toBeNull();
  });
  it('answers 404 without touching storage when the recording may not be opened, and serves nothing it cannot audit', async () => {
    h.lib.openRecording.mockRejectedValue(new RecordingError('not_found', 404));
    expect((await play()).status).toBe(404);
    expect(h.range).not.toHaveBeenCalled();
    h.lib.openRecording.mockResolvedValue({ id: REC, mime_type: 'audio/webm', byte_size: 100 });
    h.lib.auditPlayback.mockRejectedValue(new Error('db down'));
    expect((await play()).status).toBe(500);
    expect((await play({ range: 'bytes=1-' })).status).toBe(500);
  });
});

describe('settings', () => {
  it('takes the transcript switch only where calls can be written out, and says whether they can (v2.0-e2)', async () => {
    expect(await (await settingsGET()).json()).toEqual({ settings: { mode: 'off' }, transcripts_available: false });
    expect(await (await save({ ...SETTINGS, transcripts_enabled: true })).json()).toEqual({ settings: { mode: 'all' }, transcripts_available: false });
    expect(h.lib.saveRecordingSettings.mock.calls[0][1]).toEqual(SETTINGS);
    vi.mocked(callTranscriptsConfigured).mockReturnValue(true);
    try {
      expect((await (await settingsGET()).json()).transcripts_available).toBe(true);
      await save({ ...SETTINGS, transcripts_enabled: true });
      expect(h.lib.saveRecordingSettings.mock.calls[1][1]).toEqual({ ...SETTINGS, transcripts_enabled: true });
      await save();
      expect(h.lib.saveRecordingSettings.mock.calls[2][1]).toEqual(SETTINGS);
      expect((await save({ ...SETTINGS, transcripts_enabled: 'yes' })).status).toBe(400);
    } finally { vi.mocked(callTranscriptsConfigured).mockReturnValue(false); }
  });
  it('validates the whole body and maps the consent refusal', async () => {
    expect((await save()).status).toBe(200);
    expect(h.lib.saveRecordingSettings).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, userId: USER }), SETTINGS);
    h.lib.saveRecordingSettings.mockClear();
    for (const over of [{ mode: 'always' }, { retention_days: 6 }, { retention_days: 366 }, { notice_text: 'x'.repeat(501) }, { consent_confirmed: 'yes' }, { more: 1 }])
      expect((await save({ ...SETTINGS, ...over })).status).toBe(400);
    expect(h.lib.saveRecordingSettings).not.toHaveBeenCalled();
    h.lib.saveRecordingSettings.mockRejectedValue(new RecordingError('consent_required', 400));
    const refused = await save({ ...SETTINGS, consent_confirmed: false });
    expect([refused.status, (await refused.json()).code]).toEqual([400, 'consent_required']);
  });
});
