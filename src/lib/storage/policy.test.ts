import { describe, expect, it } from 'vitest';
import { MAX_CHUNKS } from '@/lib/calls/recording-limits';
import { authorizeObject, storageKey, SUPPORT_FILES_BUCKET, supportDraftPath, supportStorageKey, validateUpload, CALL_RECORDINGS_BUCKET, callRecordingChunkKey, callRecordingKey, VOICE_RECORDINGS_BUCKET, voiceRecordingKey } from './policy';

const accountId = '00000000-0000-4000-8000-000000000001';
const userId = '00000000-0000-4000-8000-000000000002';
describe('private tenant media', () => {
  it('rejects another account path and path traversal', () => {
    for (const path of ['account-00000000-0000-4000-8000-000000000003/a.png', `account-${accountId}/../a.png`, `account-${accountId}/%2e%2e/a.png`]) {
      expect(() => authorizeObject('chat-media', path, { accountId, userId }, 'read')).toThrow();
    }
    expect(storageKey('chat-media', `account-${accountId}/a.png`, { accountId, userId })).toBe(`${accountId}/chat-media/account-${accountId}/a.png`);
  });
  it('limits uploads by type and size rather than accepting arbitrary files', () => {
    expect(() => validateUpload('chat-media', 'image/png', 1024)).not.toThrow();
    expect(() => validateUpload('chat-media', 'application/x-msdownload', 1024)).toThrow();
    expect(() => validateUpload('avatars', 'image/png', 6 * 1024 * 1024)).toThrow();
    expect(() => validateUpload('chat-media', 'image/png', 17 * 1024 * 1024)).toThrow();
  });
  it('allows only own avatar writes and refuses unrecognized buckets', () => {
    expect(() => authorizeObject('avatars', `${userId}/avatar.png`, { accountId, userId }, 'write')).not.toThrow();
    expect(() => authorizeObject('avatars', '00000000-0000-4000-8000-000000000003/avatar.png', { accountId, userId }, 'write')).toThrow();
    expect(() => authorizeObject('private-secrets', `${userId}/a`, { accountId, userId }, 'read')).toThrow();
  });
  it('answers ownership refusals as 403 (another workspace, another avatar, viewer write) and malformed input as plain errors', () => {
    const status = (run: () => void) => { try { run(); return 'none'; } catch (error) { return (error as { status?: number }).status ?? 'plain'; } };
    expect(status(() => authorizeObject('chat-media', 'account-00000000-0000-4000-8000-000000000003/a.png', { accountId, userId }, 'read'))).toBe(403);
    expect(status(() => authorizeObject('avatars', '00000000-0000-4000-8000-000000000003/avatar.png', { accountId, userId }, 'write'))).toBe(403);
    expect(status(() => authorizeObject('chat-media', `account-${accountId}/a.png`, { accountId, userId, role: 'viewer' }, 'write'))).toBe(403);
    expect(status(() => authorizeObject('chat-media', `account-${accountId}/../a.png`, { accountId, userId }, 'read'))).toBe('plain');
  });
});

describe('Khaga Support files bucket', () => {
  const attachmentId = '00000000-0000-4000-8000-000000000003';
  it('keeps support objects under the workspace prefix and out of the generic media routes', () => {
    const path = supportDraftPath(accountId, userId, attachmentId);
    expect(path).toBe(`account-${accountId}/support/drafts/${userId}/${attachmentId}`);
    // Under "<account id>/", so deleteWorkspaceObjects removes it with the workspace.
    expect(supportStorageKey(accountId, path)).toBe(`${accountId}/${SUPPORT_FILES_BUCKET}/${path}`);
    expect(() => authorizeObject(SUPPORT_FILES_BUCKET, path, { accountId, userId }, 'read')).toThrow('Invalid media resource');
    expect(() => validateUpload(SUPPORT_FILES_BUCKET, 'image/png', 10)).toThrow();
  });

  it('refuses another workspace, traversal and odd paths', () => {
    const other = '00000000-0000-4000-8000-000000000009';
    expect(() => supportStorageKey(accountId, `account-${other}/support/x`)).toThrow();
    expect(() => supportStorageKey(accountId, `account-${accountId}/support/../x`)).toThrow();
    expect(() => supportStorageKey(accountId, `account-${accountId}/support/a%2Fb`)).toThrow();
    expect(() => supportStorageKey(accountId, `account-${accountId}/library/x`)).toThrow();
    expect(() => supportDraftPath(accountId, 'me', attachmentId)).toThrow();
  });
});

describe('call recordings bucket (v2.0-e)', () => {
  const recordingId = '00000000-0000-4000-8000-000000000004';
  it('keeps recordings under the workspace prefix and out of the generic media routes', () => {
    const key = callRecordingKey(accountId, recordingId);
    // Under "<account id>/", so deleteWorkspaceObjects removes it with the workspace.
    expect(key.startsWith(`${accountId}/${CALL_RECORDINGS_BUCKET}/account-${accountId}/`)).toBe(true);
    expect(callRecordingChunkKey(accountId, recordingId, 0)).not.toBe(callRecordingChunkKey(accountId, recordingId, 1));
    const path = key.slice(`${accountId}/${CALL_RECORDINGS_BUCKET}/`.length);
    expect(() => authorizeObject(CALL_RECORDINGS_BUCKET, path, { accountId, userId }, 'read')).toThrow('Invalid media resource');
    expect(() => validateUpload(CALL_RECORDINGS_BUCKET, 'audio/webm', 10)).toThrow();
  });
  it('refuses a malformed id or chunk index', () => {
    for (const bad of ['', '../x', `${recordingId}/..`]) {
      expect(() => callRecordingKey(accountId, bad)).toThrow();
      expect(() => callRecordingKey(bad, recordingId)).toThrow();
    }
    for (const index of [-1, 1.5, Number.NaN, MAX_CHUNKS]) expect(() => callRecordingChunkKey(accountId, recordingId, index)).toThrow();
    expect(() => callRecordingChunkKey(accountId, recordingId, MAX_CHUNKS - 1)).not.toThrow();
  });
});

describe('AI call recordings folder (ca1-a)', () => {
  const recordingId = '00000000-0000-4000-8000-00000000000a';
  it('keeps the audio under the workspace prefix, apart from WhatsApp recordings and out of the generic media routes', () => {
    const key = voiceRecordingKey(accountId, recordingId);
    expect(key).toBe(`${accountId}/voice-recordings/account-${accountId}/rec/${recordingId}/audio`);
    expect(voiceRecordingKey(accountId, recordingId.toUpperCase())).toBe(key);
    expect(key).not.toBe(callRecordingKey(accountId, recordingId));
    const path = key.slice(`${accountId}/${VOICE_RECORDINGS_BUCKET}/`.length);
    for (const mode of ['read', 'write'] as const) expect(() => authorizeObject(VOICE_RECORDINGS_BUCKET, path, { accountId, userId, role: 'owner' }, mode)).toThrow('Invalid media resource');
    expect(() => storageKey(VOICE_RECORDINGS_BUCKET, path, { accountId, userId })).toThrow('Invalid media resource');
    expect(() => validateUpload(VOICE_RECORDINGS_BUCKET, 'audio/ogg', 10)).toThrow();
  });
  it('refuses a malformed id', () => {
    for (const bad of ['', '../x', `${recordingId}/..`, `${recordingId}\n`]) {
      expect(() => voiceRecordingKey(accountId, bad)).toThrow();
      expect(() => voiceRecordingKey(bad, recordingId)).toThrow();
    }
  });
});
