import { describe, expect, it } from 'vitest';

import { isReservedSlug, normalizeSlug, slugProblem, slugWithSuffix, suggestWorkspaceSlug, workspaceLinkSlug } from './slug';

describe('workspace link names', () => {
  it('normalizes typed names by trimming and lowercasing only', () => {
    expect(normalizeSlug('  Acme-Shop ')).toBe('acme-shop');
    expect(normalizeSlug(42)).toBeNull();
  });

  it('accepts 3-32 lowercase letters, digits and single inner hyphens', () => {
    for (const slug of ['abc', 'acme', 'acme-shop', 'a1-b2-c3', '123', 'x'.repeat(32)]) expect(slugProblem(slug), slug).toBeNull();
    for (const slug of ['ab', 'x'.repeat(33), '-acme', 'acme-', 'ac--me', 'Acme', 'ac me', 'acmé', 'ac_me', 'ac.me', ''])
      expect(slugProblem(slug), slug).toBe('invalid_slug');
  });

  it('refuses app routes and brand words, including the WhatsApp, Meta and Facebook prefixes', () => {
    for (const slug of ['login', 'signup', 'api', 'admin', 'settings', 'www', 'dashboard', 'inbox', 'bodhinox', 'instagram', 'meta',
      'whatsapp', 'whatsapp-shop', 'whatsappbiz', 'meta-store', 'facebook', 'facebookpage'])
      expect(slugProblem(slug), slug).toBe('reserved_slug');
    expect(isReservedSlug('metaverse')).toBe(false);
    expect(slugProblem('metaverse')).toBeNull();
  });

  it('suggests a link name from a workspace name, falling back to "workspace"', () => {
    expect(suggestWorkspaceSlug("Uday's workspace")).toBe('uday-s-workspace');
    expect(suggestWorkspaceSlug('  Acme  & Co. ')).toBe('acme-co');
    expect(suggestWorkspaceSlug('Ünïcode Café')).toBe('n-code-caf');
    expect(suggestWorkspaceSlug('東京')).toBe('workspace');
    expect(suggestWorkspaceSlug('AB')).toBe('workspace');
    expect(suggestWorkspaceSlug('Login')).toBe('workspace');
    expect(suggestWorkspaceSlug('WhatsApp Store')).toBe('workspace');
    const long = suggestWorkspaceSlug('The Very Long Company Name - Trading Division');
    expect(long).toBe('the-very-long-company-name-tradi');
    expect(slugProblem(long)).toBeNull();
    expect(suggestWorkspaceSlug('abcdefghijklmnopqrstuvwxyz abcde-fgh')).toBe('abcdefghijklmnopqrstuvwxyz-abcde');
  });

  it('appends a suffix within the length limit', () => {
    expect(slugWithSuffix('acme', 1)).toBe('acme');
    expect(slugWithSuffix('acme', 2)).toBe('acme-2');
    const cut = slugWithSuffix('x'.repeat(29) + '-yy', 12);
    expect(cut).toBe('x'.repeat(29) + '-12');
    expect(slugWithSuffix('abcdefghijklmnopqrstuvwxyz-abcd', 1234)).toBe('abcdefghijklmnopqrstuvwxyz-1234');
    expect(slugProblem(slugWithSuffix('abcdefghijklmnopqrstuvwxyz-abcd', 1234))).toBeNull();
  });

  it('reads the slug of an exact /w/<slug> path only', () => {
    expect(workspaceLinkSlug('/w/acme')).toBe('acme');
    for (const path of [null, '/w', '/w/', '/w/ab', '/w/acme/x', '/w/acme?x=1', '/w/Acme', '/w/login', '//w/acme', '/dashboard'])
      expect(workspaceLinkSlug(path), String(path)).toBeNull();
  });
});
