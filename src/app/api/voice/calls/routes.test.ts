// The routes of one AI call (ca1-e) and the shared guard, with the libraries replaced: the order of the checks, 404 before
// the session while off, DELETE while off, ranges, the audit before every byte, error codes and headers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CALL = 'aaaaaaaa-3333-4333-8333-333333333333';
const RECORDING = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  role: 'agent', restricted: false, badOrigin: false, rateOk: true, order: [] as string[],
  requireRole: vi.fn(), requirePermission: vi.fn(), assertMutation: vi.fn(), checkRateLimit: vi.fn(),
  voiceCallDetail: vi.fn(), readVoiceTranscript: vi.fn(), openVoiceRecording: vi.fn(), auditVoiceReview: vi.fn(),
  deleteVoiceCall: vi.fn(), getPrivateObjectRange: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const { AuthError, ForbiddenError } = await import('@/lib/auth/errors');
  const { hasMinRole } = await import('@/lib/auth/roles');
  h.requireRole.mockImplementation(async (min: 'agent') => {
    h.order.push('role');
    if (!hasMinRole(h.role as 'agent', min)) throw new ForbiddenError('Insufficient workspace role');
    return { db: {}, userId: USER, accountId: ACCOUNT, role: h.role, account: { id: ACCOUNT, name: 'A' } };
  });
  return {
    requireRole: h.requireRole,
    toErrorResponse: (error: unknown) => Response.json({ error: error instanceof AuthError ? error.message : 'Internal server error' },
      { status: error instanceof AuthError ? error.status : 500 }),
  };
});
vi.mock('@/lib/auth/session', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  h.assertMutation.mockImplementation(async () => { h.order.push('mutation'); if (h.badOrigin) throw new ForbiddenError('Invalid request origin'); });
  return { requireSession: async () => ({}), assertMutation: h.assertMutation };
});
vi.mock('@/lib/auth/permissions', async () => {
  const { ForbiddenError } = await import('@/lib/auth/errors');
  h.requirePermission.mockImplementation(async () => { h.order.push('permission'); if (h.restricted) throw new ForbiddenError('This feature is turned off for your role'); });
  return { requirePermission: h.requirePermission };
});
vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { adminAction: { limit: 1, windowMs: 1 } }, checkRateLimit: h.checkRateLimit,
  rateLimitResponse: () => Response.json({ error: 'slow down' }, { status: 429 }),
}));
vi.mock('@/lib/voice/review', async (original) => ({
  ...(await original<object>()), voiceCallDetail: h.voiceCallDetail, readVoiceTranscript: h.readVoiceTranscript,
  openVoiceRecording: h.openVoiceRecording, auditVoiceReview: h.auditVoiceReview,
}));
vi.mock('@/lib/voice/delete-call', async (original) => ({ ...(await original<object>()), deleteVoiceCall: h.deleteVoiceCall }));
vi.mock('@/lib/storage/server', async (original) => ({ ...(await original<object>()), getPrivateObjectRange: h.getPrivateObjectRange }));

import { voiceRecordingKey } from '@/lib/storage/policy';
import { VoiceCallDeleteError } from '@/lib/voice/delete-call';
import { VoiceReviewError } from '@/lib/voice/review';
import { DELETE, GET } from './[id]/route';
import { GET as recordingGET } from './[id]/recording/route';
import { GET as transcriptGET } from './[id]/transcript/route';

type Handler = (request: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
const send = (handler: Handler, options: { id?: string; method?: string; query?: string; range?: string } = {}) => {
  const id = options.id ?? CALL;
  return handler(new Request(`http://localhost/api/voice/calls/${id}${options.query ?? ''}`, {
    method: options.method ?? 'GET', headers: options.range ? { range: options.range } : {},
  }), { params: Promise.resolve({ id }) });
};
const remove = (id?: string) => send(DELETE, { method: 'DELETE', id });
const member = (role: string) => ({ accountId: ACCOUNT, userId: USER, role });
const READS: [string, Handler, string][] = [['call', GET, 'voice.use'], ['transcript', transcriptGET, 'voice.review'], ['recording', recordingGET, 'voice.review']];

let cancelled: boolean;
const audio = (length = 100) => {
  cancelled = false;
  return {
    body: new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(length)); c.close(); }, cancel() { cancelled = true; } }, { highWaterMark: 0 }),
    length, total: 100, contentRange: undefined,
  };
};

beforeEach(() => {
  process.env.VOICE_AGENT_ENABLED = 'true';
  Object.assign(h, { role: 'agent', restricted: false, badOrigin: false, rateOk: true, order: [] });
  for (const fn of [h.voiceCallDetail, h.readVoiceTranscript, h.openVoiceRecording, h.auditVoiceReview, h.deleteVoiceCall, h.getPrivateObjectRange, h.checkRateLimit]) fn.mockReset();
  for (const fn of [h.requireRole, h.requirePermission, h.assertMutation]) fn.mockClear();
  h.checkRateLimit.mockImplementation(async () => { h.order.push('limit'); return { success: h.rateOk }; });
  h.voiceCallDetail.mockResolvedValue({ id: CALL });
  h.readVoiceTranscript.mockResolvedValue({ turns: [], next_seq: null });
  h.openVoiceRecording.mockResolvedValue({ id: RECORDING, mime_type: 'audio/ogg', byte_size: 100 });
  h.getPrivateObjectRange.mockImplementation(async (_key: string, range?: { start: number; end: number }) => {
    h.order.push('storage');
    return audio(range ? range.end - range.start + 1 : 100);
  });
  h.auditVoiceReview.mockImplementation(async () => { h.order.push('audit'); });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { delete process.env.VOICE_AGENT_ENABLED; vi.restoreAllMocks(); });

describe('the shared checks', () => {
  it('answer 404 while the switch is off, before the session is read', async () => {
    for (const value of [undefined, 'false', '1']) {
      if (value === undefined) delete process.env.VOICE_AGENT_ENABLED;
      else process.env.VOICE_AGENT_ENABLED = value;
      for (const [name, handler] of READS) expect((await send(handler)).status, name).toBe(404);
    }
    expect(h.order).toEqual([]);
  });

  it.each(READS)('%s: role, permission, limit, in that order', async (name, handler, permission) => {
    const ok = await send(handler);
    expect([ok.status, ok.headers.get('cache-control')]).toEqual([200, 'private, no-store']);
    expect(h.order.slice(0, 3)).toEqual(['role', 'permission', 'limit']);
    expect(h.requireRole).toHaveBeenCalledWith('agent');
    expect(h.requirePermission).toHaveBeenCalledWith(member('agent'), permission);
    expect(h.checkRateLimit).toHaveBeenCalledWith(`voice:${name}:${USER}`, expect.anything());
    h.rateOk = false;
    expect((await send(handler)).status).toBe(429);
    h.restricted = true;
    expect((await send(handler)).status).toBe(403);
    Object.assign(h, { restricted: false, role: 'viewer' });
    const refused = await send(handler);
    expect([refused.status, refused.headers.get('cache-control')]).toEqual([403, 'private, no-store']);
    for (const fn of [h.voiceCallDetail, h.readVoiceTranscript, h.openVoiceRecording]) expect(fn.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('answer 404 for an id that is no UUID, and pass a UUID on in lower case', async () => {
    for (const [name, handler] of READS) for (const id of ['x', `${CALL}'`, '../x']) expect((await send(handler, { id })).status, name).toBe(404);
    for (const fn of [h.voiceCallDetail, h.readVoiceTranscript, h.openVoiceRecording]) expect(fn).not.toHaveBeenCalled();
    await send(GET, { id: CALL.toUpperCase() });
    expect(h.voiceCallDetail).toHaveBeenCalledWith(member('agent'), CALL);
  });

  it('turn a refusal into its code, and anything else into 500 without its text', async () => {
    h.voiceCallDetail.mockRejectedValueOnce(new VoiceReviewError('not_found', 404));
    const hidden = await send(GET);
    expect([hidden.status, await hidden.json()]).toEqual([404, { error: 'not_found', code: 'not_found' }]);
    h.voiceCallDetail.mockRejectedValueOnce(Object.assign(new Error('caller 919876543210'), { code: 'P2010' }));
    const broken = await send(GET);
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toContain('9198');
  });
});

describe('DELETE', () => {
  beforeEach(() => { h.role = 'admin'; });

  it('checks role, origin and CSRF, permission and limit in that order, then deletes', async () => {
    const ok = await remove(CALL.toUpperCase());
    expect([ok.status, await ok.json()]).toEqual([200, { deleted: true }]);
    expect(h.order).toEqual(['role', 'mutation', 'permission', 'limit']);
    expect(h.requirePermission).toHaveBeenCalledWith(member('admin'), 'voice.settings');
    expect(h.deleteVoiceCall).toHaveBeenCalledWith(member('admin'), CALL);
  });

  it('works while the switch is off', async () => {
    delete process.env.VOICE_AGENT_ENABLED;
    expect((await remove()).status).toBe(200);
    expect(h.order).toEqual(['role', 'mutation', 'permission', 'limit']);
  });

  it('deletes nothing for an agent, a forged request, a member without the permission, a spent limit or a bad id', async () => {
    const refusals: [Partial<typeof h>, number][] = [[{ role: 'agent' }, 403], [{ badOrigin: true }, 403], [{ restricted: true }, 403], [{ rateOk: false }, 429]];
    for (const [change, status] of refusals) {
      Object.assign(h, { role: 'admin', badOrigin: false, restricted: false, rateOk: true }, change);
      expect((await remove()).status).toBe(status);
    }
    Object.assign(h, { role: 'admin', rateOk: true });
    expect((await remove('x')).status).toBe(404);
    expect(h.deleteVoiceCall).not.toHaveBeenCalled();
  });

  it('answers 409 while the call runs and 404 when it is gone', async () => {
    for (const [code, status] of [['call_running', 409], ['not_found', 404]] as const) {
      h.deleteVoiceCall.mockRejectedValueOnce(new VoiceCallDeleteError(code, status));
      const response = await remove();
      expect([response.status, await response.json()]).toEqual([status, { error: code, code }]);
    }
  });
});

describe('the transcript', () => {
  it('reads on from from_seq and refuses a malformed one', async () => {
    await send(transcriptGET);
    await send(transcriptGET, { query: '?from_seq=500' });
    expect(h.readVoiceTranscript.mock.calls.map((c) => c[2])).toEqual([0, 500]);
    for (const query of ['?from_seq=-1', '?from_seq=x', '?from_seq=12345', '?from_seq=1.5']) expect((await send(transcriptGET, { query })).status, query).toBe(400);
    expect(h.readVoiceTranscript).toHaveBeenCalledTimes(2);
  });
});

describe('the recording', () => {
  it('streams the file from the key of its own ids, inline and private', async () => {
    const response = await send(recordingGET);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'cache-control': 'private, no-store', 'content-type': 'audio/ogg', 'content-length': '100', 'accept-ranges': 'bytes',
      'content-disposition': 'inline', 'x-content-type-options': 'nosniff',
    });
    expect((await response.arrayBuffer()).byteLength).toBe(100);
    expect(h.getPrivateObjectRange).toHaveBeenCalledWith(voiceRecordingKey(ACCOUNT, RECORDING), undefined);
  });

  it.each([[undefined, 200], ['bytes=0-', 206], ['bytes=1-', 206], ['bytes=50-59', 206], ['bytes=-10', 200]])('audits range %s before its first byte', async (range, status) => {
    const response = await send(recordingGET, { range });
    expect(response.status).toBe(status);
    expect(h.auditVoiceReview).toHaveBeenCalledExactlyOnceWith(member('agent'), CALL, 'voice.recording.played');
    if (range === 'bytes=50-59') {
      expect([response.headers.get('content-range'), response.headers.get('content-length')]).toEqual(['bytes 50-59/100', '10']);
      expect(h.getPrivateObjectRange).toHaveBeenCalledWith(expect.any(String), { start: 50, end: 59 });
    }
  });

  it.each([undefined, 'bytes=0-', 'bytes=1-', 'bytes=50-59'])('sends no byte of range %s when the audit fails, and drops the open file', async (range) => {
    h.auditVoiceReview.mockRejectedValueOnce(new Error('audit down'));
    const response = await send(recordingGET, { range });
    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(cancelled).toBe(true);
  });

  it('audits nothing for a range outside the file, a hidden call, a missing file or storage that is down', async () => {
    const outside = await send(recordingGET, { range: 'bytes=100-' });
    expect([outside.status, outside.headers.get('content-range')]).toEqual([416, 'bytes */100']);
    expect(h.getPrivateObjectRange).not.toHaveBeenCalled();
    h.openVoiceRecording.mockRejectedValueOnce(new VoiceReviewError('not_found', 404));
    expect((await send(recordingGET)).status).toBe(404);
    h.getPrivateObjectRange.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'NoSuchKey' }));
    expect((await send(recordingGET)).status).toBe(404);
    h.getPrivateObjectRange.mockRejectedValueOnce(new Error(`https://bucket.example/${RECORDING}`));
    const down = await send(recordingGET);
    expect([down.status, await down.json()]).toEqual([503, { error: 'storage_unavailable', code: 'storage_unavailable' }]);
    expect(h.auditVoiceReview).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(RECORDING);
  });
});
