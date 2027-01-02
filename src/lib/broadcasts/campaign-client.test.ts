// What the campaign wizard puts on the wire: wizard-only fields never travel (the server's audience schema is strict).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/client', () => ({ authFetch }));
import { campaignReach, createInstagramCampaign, fetchCampaignListTools, saveCampaignDraft } from './campaign-client';
import { draftSchema } from './drafts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sent = () => JSON.parse(authFetch.mock.calls[0][1].body as string);
const audience = { type: 'csv' as const, csvContacts: [{ phone: '+919876543210' }], csvText: 'phone\n9876543210', csvCountryCode: '91', csvFileName: 'people.csv' };

beforeEach(() => authFetch.mockReset());

describe('a checked CSV on the wire', () => {
  it('saves a draft the server accepts, without the file text or the country code', async () => {
    authFetch.mockResolvedValue(json({ id: 'd1' }));
    await saveCampaignDraft({ name: 'Sale', channel: 'whatsapp', audience, utm: { source: 'whatsapp' } });
    const body = sent();
    expect(body.audience).not.toHaveProperty('csvText');
    expect(body.audience).not.toHaveProperty('csvCountryCode');
    expect(draftSchema.parse(body)).toMatchObject({ utm: { source: 'whatsapp' }, audience: { csvContacts: [{ phone: '+919876543210' }] } });
  });

  it('counts the audience without them', async () => {
    authFetch.mockResolvedValue(json({ count: 1, timeZone: 'UTC' }));
    await campaignReach(audience);
    expect(sent().audience).toEqual({ type: 'csv', csvContacts: [{ phone: '+919876543210' }] });
  });
});

it('says whether an Instagram campaign was made by an earlier try', async () => {
  const input = { name: 'Sale', text: 'Hi', audience: { type: 'all' as const } };
  authFetch.mockResolvedValueOnce(json({ id: 'b1', recipients: 1 }, 202)).mockResolvedValueOnce(json({ id: 'b1', recipients: 1, duplicate: true }, 202));
  expect(await createInstagramCampaign(input)).toEqual({ id: 'b1', duplicate: false });
  expect(await createInstagramCampaign(input)).toEqual({ id: 'b1', duplicate: true });
});

describe('fetchCampaignListTools', () => {
  const on = () => json({ default_country_code: '91', paste_limit: 500 });
  it('tries once more after a server or network error', async () => {
    authFetch.mockResolvedValueOnce(json({}, 500)).mockResolvedValueOnce(on());
    expect(await fetchCampaignListTools()).toEqual({ defaultCountryCode: '91', pasteLimit: 500 });
    authFetch.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(on());
    expect(await fetchCampaignListTools()).not.toBeNull();
    authFetch.mockReset().mockImplementation(async () => json({}, 503));
    expect(await fetchCampaignListTools()).toBeNull();
    expect(authFetch).toHaveBeenCalledTimes(2);
  });

  it('takes 404 as switched off, without a second try', async () => {
    authFetch.mockResolvedValue(json({}, 404));
    expect(await fetchCampaignListTools()).toBeNull();
    expect(authFetch).toHaveBeenCalledTimes(1);
  });
});
