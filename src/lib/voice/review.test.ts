// The call page's rules without a database (ca1-e): the reason keys and the transcript position. The reads and the audit
// are proved in review.integration.test.ts.
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ withTenant: vi.fn() }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.withTenant }));
vi.mock('@/lib/db/prisma', () => ({ getPrisma: () => 'app', getWorkerPrisma: () => 'worker' }));

import { parseFromSeq, readVoiceTranscript, VOICE_REASONS, voiceReasonKey } from './review';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222', CALL = '33333333-3333-4333-8333-333333333333';

describe('voiceReasonKey', () => {
  it('keeps the known codes and never passes an unknown one on', () => {
    for (const code of VOICE_REASONS) expect(voiceReasonKey(code)).toBe(code);
    expect(voiceReasonKey(null)).toBeNull();
    for (const code of ['sarvam_exploded', 'toString', '']) expect(voiceReasonKey(code)).toBe('technical');
  });

  it('has a sentence for a paused line and for a call the phone company says nobody answered', () => {
    // Stored by ca1-b's gate and by ca1-d's reader of Plivo's records.
    expect(voiceReasonKey('line_paused')).toBe('line_paused');
    expect(voiceReasonKey('provider_not_answered')).toBe('not_answered');
    // The media block of Plivo is a fault on our side of the call.
    expect(voiceReasonKey('media_left_india')).toBe('technical');
  });
});

describe('parseFromSeq', () => {
  it('starts at 0 and takes only a turn number', () => {
    expect([parseFromSeq(null), parseFromSeq(''), parseFromSeq('0'), parseFromSeq('4999')]).toEqual([0, 0, 0, 4999]);
    for (const bad of ['-1', '1e3', ' 1', '99999', 'x']) expect(() => parseFromSeq(bad)).toThrow('invalid_cursor');
  });
});

describe('readVoiceTranscript', () => {
  it('gives no words when the audit row cannot be written', async () => {
    const member = { accountId: ACCOUNT, userId: USER, role: 'agent' as const };
    const turn = { seq: 0, speaker: 'caller', content: 'private words', language: null, started_ms: 0, interrupted: false };
    h.withTenant.mockResolvedValueOnce([turn]).mockResolvedValueOnce(undefined);
    expect(await readVoiceTranscript(member, CALL, 0)).toEqual({ turns: [turn], next_seq: null });
    // As the worker role of the same workspace.
    expect(h.withTenant).toHaveBeenLastCalledWith({ accountId: ACCOUNT, role: 'owner' }, expect.any(Function), 'worker');
    h.withTenant.mockResolvedValueOnce([turn]).mockRejectedValueOnce(new Error('audit down'));
    await expect(readVoiceTranscript(member, CALL, 0)).rejects.toThrow('audit down');
  });
});
