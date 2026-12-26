// ca3-d1: which version of the calling terms counts. Everything that is missing or mistyped means none, so no customer's line goes live.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { voiceTermsVersion } from './terms';
import { callingTermsText } from './terms-text';

let root: string;
const write = (text: string) => writeFileSync(join(root, 'content/legal/calling-terms.md'), text);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'calling-terms-'));
  mkdirSync(join(root, 'content/legal'), { recursive: true });
  vi.spyOn(process, 'cwd').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('there is a text only when the file is there and has words in it', () => {
  expect(callingTermsText()).toBeNull();
  write(' \r\n\n');
  expect(callingTermsText()).toBeNull();
  write('# Invented\n');
  expect(callingTermsText()).toBe('# Invented');
});

it('a version counts only when it is written well and its text is there', () => {
  expect(voiceTermsVersion({ VOICE_TERMS_VERSION: '2027-01' })).toBeNull();
  write('# Invented\n');
  for (const version of ['2027-01', 'v1.0_b', 'x'.repeat(40)]) expect(voiceTermsVersion({ VOICE_TERMS_VERSION: version })).toBe(version);
  expect(voiceTermsVersion({ VOICE_TERMS_VERSION: ' 2027-01\n' })).toBe('2027-01');
  for (const version of [undefined, '', ' ', 'two words', '2027/01', '2027-01\n2', 'वर्ष', 'x'.repeat(41)]) expect(voiceTermsVersion({ VOICE_TERMS_VERSION: version }), String(version)).toBeNull();
});
