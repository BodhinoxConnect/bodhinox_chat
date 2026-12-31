// Stage 3A ref links: what an author may create, what an inbound ref may be
// stored as (the same pattern as contact_channel_identities_last_ref_check),
// and the ig.me link. The inbound referral payload itself needs a live capture.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeQr } from '@/lib/qr/encode';
import { IG_REF_STORED, isRefKey, normalizeInboundRef, refKeyMatches, refLinkUrl, refTapId, refTapTime, splitRefData, toRefKey } from './ref-links';

describe('data after the key (A06)', () => {
  it('reads the key and the data, and drops data it does not accept', () => {
    expect(splitRefData('summer=partner42')).toEqual({ key: 'summer', data: 'partner42' });
    expect(splitRefData(' Summer=A-b_9 ')).toEqual({ key: 'Summer', data: 'A-b_9' });
    expect(splitRefData(`summer=${'x'.repeat(64)}`)).toEqual({ key: 'summer', data: 'x'.repeat(64) });
    for (const bad of ['', '=', 'a=b', 'x'.repeat(65), 'x'.repeat(3000), 'a b', '<b>x</b>', '+91 98765', 'a.b', '\u0967\u0968', 'a\nb', '{{vars.x}}', '%3D']) {
      expect(splitRefData(`summer=${bad}`), bad).toEqual({ key: 'summer', data: null });
    }
  });

  it('is nothing without "=" or without a valid key', () => {
    for (const none of ['summer', '', '=partner42', 'bad key=x', `${'k'.repeat(65)}=x`, null, 7, { key: 'summer' }]) expect(splitRefData(none)).toBeNull();
  });

  it('builds a link that is read back the same, and refuses other data', () => {
    const link = refLinkUrl('@shop', 'summer', 'partner42')!;
    expect(link).toBe('https://ig.me/m/shop?ref=summer=partner42');
    expect(splitRefData(new URL(link).searchParams.get('ref'))).toEqual({ key: 'summer', data: 'partner42' });
    expect(refLinkUrl('shop', 'summer', '')).toBe('https://ig.me/m/shop?ref=summer');
    for (const bad of ['a b', 'a=b', 'a&x=1', 'x'.repeat(65)]) expect(refLinkUrl('shop', 'summer', bad)).toBeNull();
  });

  it('always fits a QR code, at the longest name, key and data', () => {
    expect(encodeQr(refLinkUrl('u'.repeat(30), 'k'.repeat(64), 'd'.repeat(64))!).length).toBeGreaterThan(20);
  });
});

describe('the id of a tap (A06)', () => {
  it('holds the time of the tap, and nothing else is read as one', () => {
    const account = '11111111-1111-4111-8111-111111111111', identity = '22222222-2222-4222-8222-222222222222';
    const id = refTapId(account, identity, 1_800_000_000_123);
    expect(id).toBe(`flow-ref:${account}:${identity}:1800000000123`);
    expect(refTapTime(id)).toEqual(new Date(1_800_000_000_123));
    for (const other of [`${id}4`, `x${id}`, `flow-ref:${identity}:1800000000123`, `connect:${account}`, 'mid.abc', '', null, undefined, 1_800_000_000_123]) expect(refTapTime(other)).toBeNull();
  });
});

describe('ref keys', () => {
  it('accepts short link-safe keys only', () => {
    for (const key of ['summer-sale', 'bio', 'Promo_2026', 'x'.repeat(64)]) expect(isRefKey(key), key).toBe(true);
    for (const key of ['', 'has space', 'a/b', 'x'.repeat(65), 'naïve', 'a:b', 12, null]) expect(isRefKey(key), String(key)).toBe(false);
  });

  it('turns typed text into a key', () => {
    expect(toRefKey('  Summer sale 2026 ')).toBe('Summer-sale-2026');
    expect(toRefKey('bio/link?')).toBe('biolink');
    expect(toRefKey('!!!')).toBe('');
    expect(toRefKey('y'.repeat(100))).toHaveLength(64);
  });

  it('matches a trigger’s keys without case, ignoring invalid keys', () => {
    expect(refKeyMatches(['summer-sale', 'bio'], 'SUMMER-SALE')).toBe(true);
    expect(refKeyMatches(['summer-sale'], 'summer')).toBe(false);
    expect(refKeyMatches(['has space'], 'has space')).toBe(false);
    expect(refKeyMatches([], 'bio')).toBe(false);
  });
});

describe('inbound refs', () => {
  it('keeps what Meta allows, trimmed, and drops anything else', () => {
    expect(normalizeInboundRef(' summer-sale ')).toBe('summer-sale');
    expect(normalizeInboundRef('utm=ad/1.2:3+x_y')).toBe('utm=ad/1.2:3+x_y');
    for (const value of ['', '   ', 'a b', 'x'.repeat(251), '<script>', 'ref\n2', 42, undefined, null])
      expect(normalizeInboundRef(value), String(value)).toBeNull();
  });

  it('uses the same pattern as the database check', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261117130300_contact_ig_ref', 'migration.sql'), 'utf8');
    expect(sql).toContain(`CHECK (last_ref ~ '${IG_REF_STORED.source}')`);
  });
});

describe('ref link URL', () => {
  it('builds the ig.me link for a username and key', () => {
    expect(refLinkUrl('bodhinox.shop', 'summer-sale')).toBe('https://ig.me/m/bodhinox.shop?ref=summer-sale');
    expect(refLinkUrl('@brand_1', 'bio')).toBe('https://ig.me/m/brand_1?ref=bio');
  });

  it('refuses a bad username or key', () => {
    expect(refLinkUrl('', 'bio')).toBeNull();
    expect(refLinkUrl('bad name', 'bio')).toBeNull();
    expect(refLinkUrl('x'.repeat(31), 'bio')).toBeNull();
    expect(refLinkUrl('brand', 'bad key')).toBeNull();
    expect(refLinkUrl('brand/../x', 'bio')).toBeNull();
  });
});
