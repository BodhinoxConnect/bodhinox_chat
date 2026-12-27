import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertStagingRecipient, StagingSendRefusedError, stagingMailRecipients } from './staging-guard';

afterEach(() => vi.unstubAllEnvs());
const staging = (list: string) => { vi.stubEnv('APP_ENV', 'staging'); vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', list); };
const refused = (fn: () => void) => { try { fn(); return null; } catch (e) { return e as Error; } };

describe('assertStagingRecipient', () => {
  it('production never refuses', () => {
    vi.stubEnv('APP_ENV', '');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '');
    for (const [c, r] of [['whatsapp', '919999999999'], ['instagram', '1'], ['email', 'x@y.z'], ['instagram_comment', 'comments'], ['email', '']] as const)
      expect(() => assertStagingRecipient(c, r)).not.toThrow();
  });

  it('an empty list refuses everything', () => {
    staging('');
    expect(refused(() => assertStagingRecipient('whatsapp', '919876543210'))).toBeInstanceOf(StagingSendRefusedError);
    expect(refused(() => assertStagingRecipient('email', 'qa@example.test'))).toBeInstanceOf(StagingSendRefusedError);
    expect(refused(() => assertStagingRecipient('instagram', '1784'))).toBeInstanceOf(StagingSendRefusedError);
    expect(refused(() => assertStagingRecipient('instagram_comment', 'comments'))).toBeInstanceOf(StagingSendRefusedError);
  });

  it('allows listed recipients and refuses the rest', () => {
    staging('+91 98765 43210, QA@example.test, @team.example.test, ig:1784, US.1349');
    expect(() => assertStagingRecipient('whatsapp', '919876543210')).not.toThrow();
    expect(() => assertStagingRecipient('whatsapp', '+91-98765-43210')).not.toThrow();
    expect(() => assertStagingRecipient('whatsapp', 'US.1349')).not.toThrow();
    expect(() => assertStagingRecipient('email', 'qa@EXAMPLE.test')).not.toThrow();
    expect(() => assertStagingRecipient('email', 'dev@team.example.test')).not.toThrow();
    expect(() => assertStagingRecipient('instagram', '1784')).not.toThrow();
    expect(refused(() => assertStagingRecipient('whatsapp', '919999999999'))).toBeInstanceOf(StagingSendRefusedError);
    expect(refused(() => assertStagingRecipient('email', 'dev@evil-team.example.test'))).toBeInstanceOf(StagingSendRefusedError);
    expect(refused(() => assertStagingRecipient('instagram', '1785'))).toBeInstanceOf(StagingSendRefusedError);
    expect(refused(() => assertStagingRecipient('instagram_comment', 'comments'))).toBeInstanceOf(StagingSendRefusedError);
    expect(refused(() => assertStagingRecipient('whatsapp', null))).toBeInstanceOf(StagingSendRefusedError);
  });

  it('a phone call the AI makes needs its number on the list, whatever else is there', () => {
    staging('+91 98765 43210, ig:919999999999, US.1349');
    expect(() => assertStagingRecipient('voice', '919876543210')).not.toThrow();
    for (const other of ['919999999999', 'US.1349', '', null]) expect(refused(() => assertStagingRecipient('voice', other))).toBeInstanceOf(StagingSendRefusedError);
    staging('');
    expect(refused(() => assertStagingRecipient('voice', '919876543210'))).toBeInstanceOf(StagingSendRefusedError);
  });

  it('comment replies need ig:comments', () => {
    staging('ig:comments');
    expect(() => assertStagingRecipient('instagram_comment', 'comments')).not.toThrow();
  });

  it('the error names the channel only, never the recipient', () => {
    staging('');
    const error = refused(() => assertStagingRecipient('whatsapp', '919999999999'))!;
    expect(error.name).toBe('StagingSendRefusedError');
    expect(error.message).toBe('Staging refuses this whatsapp send');
    expect(error.message).not.toContain('9999');
  });
});

describe('stagingMailRecipients', () => {
  it('reads strings, address objects and arrays from to, cc and bcc', () => {
    expect(stagingMailRecipients({ to: 'A <a@x.test>, b@x.test', cc: { address: 'c@x.test' }, bcc: ['d@x.test', { address: 'e@x.test' }] }))
      .toEqual(['a@x.test', 'b@x.test', 'c@x.test', 'd@x.test', 'e@x.test']);
    expect(stagingMailRecipients({})).toEqual([]);
  });
});
