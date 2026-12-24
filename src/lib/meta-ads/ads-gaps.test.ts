// Ads gaps, phases 2-3: placements (incl. WhatsApp Status), targeting search
// choices, video and carousel creatives, review feedback, and rule maths.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAdVideo, parseAdCreateInput, parseAdReachInput, parseAdVariantInput } from './create';
import { adSetForm, adTargeting, createCreative, creativeSpec, getReachEstimate, placementTargeting, reachEstimateOf, reviewFeedbackOf, searchTargeting, statusIdentity, type AdSetInput, type CreativeInput } from './graph';
import { parseAdRuleInput, ruleMatches, ruleResults, ruleValue } from './rules';

const NOW = Date.parse('2026-11-20T10:00:00Z');
const HASH = 'abcdef0123456789abcdef0123456789';
const base = { adAccountId: '555', kind: 'whatsapp', name: 'Ad', dailyBudgetMinor: 50000, countries: ['IN'], primaryText: 'Hi', imageHash: HASH };
const parse = (over: Record<string, unknown> = {}) => parseAdCreateInput({ ...base, ...over }, NOW);
const adSet = (over: Partial<AdSetInput> = {}): Record<string, unknown> => JSON.parse(adSetForm({
  name: 'S', campaignId: '1', kind: 'whatsapp', pageId: '2', dailyBudgetMinor: 100, startTime: 'x', endTime: null,
  countries: ['IN', 'US'], ageMin: 18, ageMax: 65, genders: [], whatsappNumber: null, status: 'PAUSED', ...over,
}).targeting);
const creative = (over: Partial<CreativeInput> = {}) => creativeSpec({
  name: 'C', kind: 'whatsapp', pageId: '2', instagramUserId: null, primaryText: 'Hi', headline: 'H', description: null, imageHash: HASH,
  linkUrl: null, leadFormId: null, ctaType: 'WHATSAPP_MESSAGE', welcomeMessage: null, ...over,
});

describe('placements', () => {
  it('none is automatic; Messenger and Audience Network bring Facebook along', () => {
    expect(placementTargeting([])).toEqual({});
    expect(placementTargeting(['instagram'])).toEqual({ publisher_platforms: ['instagram'] });
    expect(new Set(placementTargeting(['messenger', 'audience_network']).publisher_platforms as string[]))
      .toEqual(new Set(['messenger', 'audience_network', 'facebook']));
  });

  it('WhatsApp Status adds the Instagram Stories position Meta requires, unless Instagram is already chosen', () => {
    expect(placementTargeting(['whatsapp_status'])).toEqual({
      publisher_platforms: ['whatsapp', 'instagram'], whatsapp_positions: ['status'], instagram_positions: ['story'],
    });
    const both = placementTargeting(['instagram', 'whatsapp_status']);
    expect(both.instagram_positions).toBeUndefined();
    expect(both.whatsapp_positions).toEqual(['status']);
  });

  it('a WhatsApp Status ad says who posts it (the chosen number, else the Page) and counts in people of unknown age', () => {
    const base = { kind: 'whatsapp', pageId: '2', placements: ['whatsapp_status'], whatsappNumber: '+15550001111' } as const;
    expect(statusIdentity(base)).toEqual({ whatsapp_phone_number: '+15550001111' });
    expect(statusIdentity({ ...base, whatsappNumber: null })).toEqual({ wamo_whatsapp_identity_id: '2' });
    expect(statusIdentity({ ...base, kind: 'website' })).toEqual({ wamo_whatsapp_identity_id: '2' });
    expect(statusIdentity({ ...base, placements: ['instagram'] })).toBeNull();
    expect(adSet({ placements: ['whatsapp_status'] }).user_age_unknown).toBe(true);
    expect(adSet({ placements: ['whatsapp_status'], ageMin: 25, ageMax: 40 }).user_age_unknown).toBe(false);
    expect(adSet({}).user_age_unknown).toBeUndefined();
  });
});

describe('the WhatsApp Status identity switch', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  const sent = async () => {
    const bodies: URLSearchParams[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(new URLSearchParams(String(init?.body)));
      return new Response(JSON.stringify({ id: '9' }), { status: 200 });
    }));
    await createCreative('555', 'token', {
      name: 'Ad', kind: 'whatsapp', pageId: '2', instagramUserId: null, primaryText: 'Hi', headline: null, description: null, imageHash: 'h',
      linkUrl: null, leadFormId: null, ctaType: 'WHATSAPP_MESSAGE', welcomeMessage: null, placements: ['whatsapp_status'], whatsappNumber: '+15550001111',
    });
    return bodies[0];
  };

  it('is off by default: the creative has only its name and story', async () => {
    vi.stubEnv('META_ADS_STATUS_IDENTITY_ENABLED', '');
    const body = await sent();
    expect(body.get('name')).toBe('Ad');
    expect(body.get('object_story_spec')).toBeTruthy();
    expect(body.has('wamo_whatsapp_identity_spec')).toBe(false);
  });

  it('on: the creative also says who posts it', async () => {
    vi.stubEnv('META_ADS_STATUS_IDENTITY_ENABLED', 'true');
    expect(JSON.parse((await sent()).get('wamo_whatsapp_identity_spec')!)).toEqual({ whatsapp_phone_number: '+15550001111' });
  });
});

describe('targeting', () => {
  it('a country with a chosen city or region is narrowed to it; interests and languages are added', () => {
    const t = adSet({
      places: [{ type: 'city', key: '2295424', name: 'Mumbai', countryCode: 'IN' }, { type: 'region', key: '1729', name: 'Goa', countryCode: 'IN' }],
      interests: [{ id: '6003107902433', name: 'Yoga' }], locales: [6, 24],
    });
    expect(t.geo_locations).toEqual({
      countries: ['US'], regions: [{ key: '1729' }], cities: [{ key: '2295424', radius: 25, distance_unit: 'kilometer' }],
    });
    expect(t.flexible_spec).toEqual([{ interests: [{ id: '6003107902433', name: 'Yoga' }] }]);
    expect(t.locales).toEqual([6, 24]);
  });

  it('refuses a malformed place key before any call', () => {
    expect(() => adSet({ places: [{ type: 'city', key: '1 OR 1', name: 'x', countryCode: null }] })).toThrow();
  });
});

describe('audience size', () => {
  afterEach(() => vi.unstubAllGlobals());
  const who = { adAccountId: '555', countries: ['IN'], ageMin: 25, ageMax: 40, genders: [2], placements: ['whatsapp_status'] };

  it('reads the audience half of a create request and refuses a malformed one', () => {
    expect(parseAdReachInput(who)).toEqual({ ...who, audienceIds: [], excludedAudienceIds: [], interests: [], places: [], locales: [] });
    for (const bad of [{ adAccountId: 'act_1' }, { countries: [] }, { ageMin: 50 }, { genders: [3] }, { placements: ['tv'] }, { audienceIds: ['x'] }]) {
      expect(parseAdReachInput({ ...who, ...bad })).toBeNull();
    }
    expect(parseAdReachInput(null)).toBeNull();
  });

  it('takes Meta\'s range, and gives none for -1 or an unknown answer', () => {
    expect(reachEstimateOf({ users_lower_bound: 1000, users_upper_bound: 2000 })).toEqual({ low: 1000, high: 2000 });
    expect(reachEstimateOf([{ users_lower_bound: 0, users_upper_bound: 1000 }])).toEqual({ low: 0, high: 1000 });
    expect(reachEstimateOf({ users_lower_bound: -1, users_upper_bound: -1 })).toBeNull();
    expect(reachEstimateOf([])).toBeNull();
    expect(reachEstimateOf(undefined)).toBeNull();
  });

  it('is a GET that sizes the same targeting the ad set is made with', async () => {
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ data: { users_lower_bound: 10, users_upper_bound: 20 } }), { status: 200 });
    }));
    const input = parseAdReachInput(who)!;
    expect(await getReachEstimate('555', 'token', input)).toEqual({ low: 10, high: 20 });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(new URL(calls[0].url).pathname).toMatch(/\/act_555\/reachestimate$/);
    expect(JSON.parse(new URL(calls[0].url).searchParams.get('targeting_spec')!)).toEqual(JSON.parse(JSON.stringify(adTargeting(input))));
  });
});

describe('creatives', () => {
  it('a video ad sends video_data with its thumbnail and a WhatsApp button that carries its link', () => {
    const spec = creative({ format: 'video', videoId: '777', welcomeMessage: 'Hi there' });
    expect(spec.link_data).toBeUndefined();
    expect(spec.video_data).toMatchObject({
      video_id: '777', image_hash: HASH, message: 'Hi', title: 'H',
      call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP', link: 'https://api.whatsapp.com/send' } },
    });
    expect((spec.video_data as Record<string, unknown>).page_welcome_message).toBeDefined();
    expect(() => creative({ format: 'video', videoId: null })).toThrow();
  });

  it('a carousel sends 2-10 cards; website cards may each open their own page', () => {
    const cards = [
      { imageHash: HASH, headline: 'One', description: null, link: 'https://shop.example/a' },
      { imageHash: HASH, headline: null, description: 'Two', link: null },
    ];
    const spec = creative({ kind: 'website', ctaType: 'SHOP_NOW', linkUrl: 'https://shop.example', format: 'carousel', cards });
    const link = spec.link_data as { child_attachments: Record<string, unknown>[]; link: string };
    expect(link.link).toBe('https://shop.example');
    expect(link.child_attachments).toHaveLength(2);
    expect(link.child_attachments[0]).toMatchObject({ name: 'One', link: 'https://shop.example/a', call_to_action: { type: 'SHOP_NOW', value: { link: 'https://shop.example/a' } } });
    expect(link.child_attachments[1]).toMatchObject({ description: 'Two', link: 'https://shop.example' });
    expect(() => creative({ format: 'carousel', cards: cards.slice(0, 1) })).toThrow();
  });

  it('a single image keeps the shape it had before', () => {
    expect(creative()).toEqual({
      page_id: '2',
      link_data: {
        message: 'Hi', image_hash: HASH, name: 'H', link: 'https://api.whatsapp.com/send',
        call_to_action: { type: 'WHATSAPP_MESSAGE', value: { app_destination: 'WHATSAPP' } },
      },
    });
  });
});

describe('review feedback', () => {
  it("joins Meta's review reasons and delivery issues, without duplicates or control characters", () => {
    expect(reviewFeedbackOf({
      ad_review_feedback: { global: { POLICY: 'Ads may not make health claims.' }, placement_specific: { instagram: { POLICY: 'Ads may not make health claims.' } } },
      issues_info: [{ error_summary: 'Image text\u0007 too long' }],
    })).toBe('Ads may not make health claims. · Image text  too long');
    expect(reviewFeedbackOf({})).toBeNull();
    expect(reviewFeedbackOf({ ad_review_feedback: { global: { A: 'x'.repeat(2000) } } })).toHaveLength(1000);
  });
});

describe('targeting search', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks Meta with the token in the header and keeps only well-formed options', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const answers: Record<string, unknown[]> = {
      adinterest: [{ id: '600', name: 'Yoga', path: ['Fitness', 'Yoga'], audience_size_upper_bound: 1200 }, { id: 'bad', name: 'x' }],
      adgeolocation: [{ key: '2295424', name: 'Mumbai', type: 'city', country_code: 'IN', region: 'Maharashtra', country_name: 'India' },
        { key: '1', name: 'Zip', type: 'zip' }],
      adlocale: [{ key: 6, name: 'English (US)' }, { key: 'x', name: 'bad' }],
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, auth: new Headers(init.headers).get('authorization') });
      return new Response(JSON.stringify({ data: answers[new URL(url).searchParams.get('type')!] }), { status: 200 });
    }));
    expect(await searchTargeting('interest', 'yoga', 'tok')).toEqual([{ type: 'interest', id: '600', name: 'Yoga', detail: 'Fitness', countryCode: null, size: 1200 }]);
    expect(await searchTargeting('place', 'mum', 'tok')).toEqual([
      { type: 'city', id: '2295424', name: 'Mumbai', detail: 'Maharashtra, India', countryCode: 'IN', size: null }]);
    expect(await searchTargeting('locale', 'eng', 'tok')).toEqual([{ type: 'locale', id: '6', name: 'English (US)', detail: null, countryCode: null, size: null }]);
    expect(calls.every((c) => c.auth === 'Bearer tok' && !c.url.includes('tok'))).toBe(true);
    expect(new URL(calls[1].url).searchParams.get('location_types')).toBe('["region","city"]');
  });
});

describe('create input (formats and targeting)', () => {
  it('a video needs its uploaded id; a carousel 2-10 cards and a goal that supports it', () => {
    expect(parse({ format: 'video' })).toBeNull();
    expect(parse({ format: 'video', videoId: '777' })).toMatchObject({ format: 'video', videoId: '777', cards: null });
    const cards = [{ imageHash: HASH, headline: 'A' }, { imageHash: HASH }];
    expect(parse({ format: 'carousel', cards, imageHash: undefined })).toMatchObject({ format: 'carousel', imageHash: HASH });
    expect(parse({ format: 'carousel', cards: cards.slice(0, 1) })).toBeNull();
    expect(parse({ format: 'carousel', cards, kind: 'instagram_direct' })).toBeNull();
    expect(parse({ format: 'carousel', cards: [{ imageHash: 'nope' }, { imageHash: HASH }] })).toBeNull();
    expect(parse({ format: 'gif' })).toBeNull();
  });

  it('WhatsApp Status is offered for WhatsApp and website ads only; targeting choices are checked', () => {
    expect(parse({ placements: ['whatsapp_status'] })?.placements).toEqual(['whatsapp_status']);
    expect(parse({ kind: 'lead_form', leadFormId: '9', placements: ['whatsapp_status'] })).toBeNull();
    expect(parse({ placements: ['tiktok'] })).toBeNull();
    expect(parse({ interests: [{ id: '600', name: 'Yoga' }, { id: '600', name: 'Yoga' }] })?.interests).toEqual([{ id: '600', name: 'Yoga' }]);
    expect(parse({ interests: [{ id: 'x', name: 'Yoga' }] })).toBeNull();
    expect(parse({ places: [{ type: 'city', key: '22', name: 'Mumbai', countryCode: 'IN' }] })?.places).toHaveLength(1);
    expect(parse({ places: [{ type: 'zip', key: '22', name: 'x' }] })).toBeNull();
    expect(parse({ locales: [6, 6, 24] })?.locales).toEqual([6, 24]);
    expect(parse({ locales: ['en'] })).toBeNull();
  });

  it('a variant needs a source draft, text and an image', () => {
    const id = '33333333-3333-4333-8333-333333333333';
    expect(parseAdVariantInput({ sourceId: id, primaryText: 'B text', imageHash: HASH })).toMatchObject({ sourceId: id, name: null, headline: null });
    for (const bad of [{ sourceId: 'x', primaryText: 'B', imageHash: HASH }, { sourceId: id, primaryText: '', imageHash: HASH }, { sourceId: id, primaryText: 'B', imageHash: 'x' }])
      expect(parseAdVariantInput(bad)).toBeNull();
  });

  it('accepts MP4/MOV by their first bytes only', () => {
    expect(isAdVideo(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0]))).toBe(true);
    expect(isAdVideo(new TextEncoder().encode('<script>alert(1)</script>'))).toBe(false);
  });
});

describe('rules', () => {
  it('parses a rule; a CTR is at most 100%', () => {
    const rule = { name: ' Stop  costly ', level: 'adset', metric: 'cost_per_result', operator: 'gt', threshold: 200, windowDays: 3, action: 'pause' };
    expect(parseAdRuleInput(rule)).toEqual({ name: 'Stop costly', level: 'adset', metric: 'cost_per_result', operator: 'gt', threshold: 200, windowDays: 3, minSpend: 0, action: 'pause' });
    for (const bad of [{ windowDays: 2 }, { threshold: -1 }, { metric: 'roas' }, { action: 'delete' }, { metric: 'ctr', threshold: 150 }, { name: '' }])
      expect(parseAdRuleInput({ ...rule, ...bad }), JSON.stringify(bad)).toBeNull();
  });

  it('measures each metric; spend with no result is the worst cost per result', () => {
    const totals = { spend: 600, impressions: 20_000, clicks: 100, results: 3 };
    expect(ruleValue('cost_per_result', totals)).toBe(200);
    expect(ruleValue('ctr', totals)).toBe(0.5);
    expect(ruleValue('cpm', totals)).toBe(30);
    expect(ruleValue('cost_per_result', { ...totals, results: 0 })).toBe(Number.POSITIVE_INFINITY);
    expect(ruleValue('ctr', { ...totals, impressions: 0 })).toBeNull();
  });

  it('counts link clicks for website-traffic ads, and nothing is known unless the goal is one we store', () => {
    const none = { linkClicks: 40, results: 0, countedGoal: false, someCountedGoal: false };
    expect(ruleResults({ ...none, objective: 'OUTCOME_TRAFFIC' })).toBe(40);
    expect(ruleResults({ ...none, objective: 'LINK_CLICKS', linkClicks: 0 })).toBe(0);
    expect(ruleResults({ ...none, objective: 'OUTCOME_ENGAGEMENT' })).toBeNull();
    expect(ruleResults({ ...none, objective: null })).toBeNull();
    expect(ruleResults({ ...none, objective: 'OUTCOME_ENGAGEMENT', countedGoal: true, someCountedGoal: true })).toBe(0);
    // One stray chat does not make a video-view ad measurable.
    expect(ruleResults({ ...none, objective: 'OUTCOME_ENGAGEMENT', results: 1 })).toBeNull();
    // Traffic bought for chats counts chats; mixed with link-click ad sets, neither.
    expect(ruleResults({ ...none, objective: 'OUTCOME_TRAFFIC', countedGoal: true, someCountedGoal: true })).toBe(0);
    expect(ruleResults({ ...none, objective: 'OUTCOME_TRAFFIC', someCountedGoal: true })).toBeNull();
  });

  it('without a minimum spend, no result counts only after spending what one result may cost', () => {
    const rule = { operator: 'gt' as const, threshold: 150, minSpend: 0 };
    expect(ruleMatches(rule, 149, Number.POSITIVE_INFINITY)).toBe(false);
    expect(ruleMatches(rule, 150, Number.POSITIVE_INFINITY)).toBe(true);
    expect(ruleMatches({ ...rule, minSpend: 50 }, 60, Number.POSITIVE_INFINITY)).toBe(true);
  });

  it('acts only past the threshold and after the minimum spend', () => {
    const rule = { operator: 'gt' as const, threshold: 150, minSpend: 500 };
    expect(ruleMatches(rule, 600, 200)).toBe(true);
    expect(ruleMatches(rule, 400, 200)).toBe(false);
    expect(ruleMatches(rule, 600, 100)).toBe(false);
    expect(ruleMatches(rule, 600, Number.POSITIVE_INFINITY)).toBe(true);
    expect(ruleMatches({ operator: 'lt', threshold: 1, minSpend: 0 }, 10, 0.5)).toBe(true);
    expect(ruleMatches(rule, 600, null)).toBe(false);
  });
});
