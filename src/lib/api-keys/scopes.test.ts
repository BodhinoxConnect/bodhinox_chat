import { describe, expect, it } from 'vitest';
import {
  API_SCOPES,
  CALL_SCOPES,
  EXTRA_SCOPES,
  SCOPE_DESCRIPTIONS,
  hasScope,
  isApiScope,
  normalizeScopes,
} from './scopes';

describe('isApiScope', () => {
  it('accepts every declared scope', () => {
    for (const s of API_SCOPES) expect(isApiScope(s)).toBe(true);
  });

  it('rejects unknown strings and non-strings', () => {
    expect(isApiScope('messages:delete')).toBe(false);
    expect(isApiScope('')).toBe(false);
    expect(isApiScope(null)).toBe(false);
    expect(isApiScope(42)).toBe(false);
  });
});

describe('normalizeScopes', () => {
  it('passes a valid list through, de-duplicated', () => {
    expect(
      normalizeScopes(['messages:send', 'messages:send', 'contacts:read'])
    ).toEqual(['messages:send', 'contacts:read']);
  });

  it('knows the calling scopes', () => {
    expect(normalizeScopes([...CALL_SCOPES])).toEqual(['calls:read', 'calls:write']);
    for (const scope of CALL_SCOPES) expect(SCOPE_DESCRIPTIONS[scope]).toBeTruthy();
  });

  it('knows the list scopes for automation tools (v1.2-e)', () => {
    const scopes = ['templates:read', 'flows:read'] as const;
    expect(normalizeScopes([...scopes])).toEqual(scopes);
    for (const scope of scopes) expect(SCOPE_DESCRIPTIONS[scope]).toBeTruthy();
  });

  it('knows the list and file scopes of the public API additions (v3.2-e)', () => {
    expect([...EXTRA_SCOPES]).toEqual(['lists:read', 'lists:write', 'media:read', 'media:write']);
    expect(normalizeScopes([...EXTRA_SCOPES])).toEqual(EXTRA_SCOPES);
    for (const scope of EXTRA_SCOPES) expect(SCOPE_DESCRIPTIONS[scope]).toBeTruthy();
  });

  it('treats an empty array as valid (key with no scopes)', () => {
    expect(normalizeScopes([])).toEqual([]);
  });

  it('returns null if any entry is not a known scope', () => {
    expect(normalizeScopes(['messages:send', 'bogus'])).toBeNull();
  });

  it('returns null for non-array input', () => {
    expect(normalizeScopes('messages:send')).toBeNull();
    expect(normalizeScopes(undefined)).toBeNull();
  });
});

describe('hasScope', () => {
  it('is true when the scope is present', () => {
    expect(hasScope(['messages:send', 'contacts:read'], 'contacts:read')).toBe(
      true
    );
  });

  it('is false when the scope is absent or the list is empty', () => {
    expect(hasScope(['messages:send'], 'contacts:read')).toBe(false);
    expect(hasScope([], 'messages:send')).toBe(false);
  });
});

describe('SCOPE_DESCRIPTIONS', () => {
  it('has a description for every scope', () => {
    for (const s of API_SCOPES) {
      expect(SCOPE_DESCRIPTIONS[s]).toBeTruthy();
    }
  });
});
