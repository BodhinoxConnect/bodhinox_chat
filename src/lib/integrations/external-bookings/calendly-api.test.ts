import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CalendlyConnectError, createCalendlySubscription, deleteCalendlySubscription } from './calendly-api';

const ORG = 'https://api.calendly.com/organizations/O1', USER = 'https://api.calendly.com/users/U1';
const SUB = 'https://api.calendly.com/webhook_subscriptions/W1';
const input = { accessToken: 'secret-token-value-123', callbackUrl: 'https://app.test/api/hooks/bookings/calendly/bhk_x', signingKey: 'key' };
const reply = (status: number, resource?: unknown) => new Response(JSON.stringify(resource ? { resource } : { message: 'no' }), { status });
const me = () => reply(200, { uri: USER, current_organization: ORG });
const fetchMock = vi.fn<typeof fetch>();
const sent = (n: number) => JSON.parse(fetchMock.mock.calls[n][1]!.body as string);

beforeEach(() => vi.stubGlobal('fetch', fetchMock));
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('createCalendlySubscription', () => {
  it('subscribes the organization to the two events with our own signing key', async () => {
    fetchMock.mockResolvedValueOnce(me()).mockResolvedValueOnce(reply(201, { uri: SUB }));
    expect(await createCalendlySubscription(input)).toEqual({ scope: 'organization', subscriptionUri: SUB, organization: ORG, user: USER });
    expect(sent(1)).toEqual({ url: input.callbackUrl, events: ['invitee.created', 'invitee.canceled'], organization: ORG, scope: 'organization', signing_key: 'key' });
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/api\.calendly\.com\//);
      expect(init).toMatchObject({ redirect: 'error', headers: { Authorization: `Bearer ${input.accessToken}` } });
    }
  });
  it('falls back to the member alone when the organization is refused', async () => {
    fetchMock.mockResolvedValueOnce(me()).mockResolvedValueOnce(reply(403)).mockResolvedValueOnce(reply(201, { uri: 'https://evil.example/x' }));
    expect(await createCalendlySubscription(input)).toEqual({ scope: 'user', subscriptionUri: null, organization: ORG, user: USER });
    expect(sent(2)).toMatchObject({ scope: 'user', user: USER });
  });
  it.each([[401, 'calendly_token_invalid'], [409, 'calendly_exists'], [400, 'calendly_url_refused'], [500, 'calendly_unavailable']])(
    'turns %i into %s', async (status, code) => {
      fetchMock.mockResolvedValueOnce(me()).mockResolvedValueOnce(reply(status));
      await expect(createCalendlySubscription(input)).rejects.toMatchObject({ code });
    });
  it('refuses twice 403, a wrong token and a strange answer', async () => {
    fetchMock.mockResolvedValueOnce(me()).mockResolvedValueOnce(reply(403)).mockResolvedValueOnce(reply(403));
    await expect(createCalendlySubscription(input)).rejects.toMatchObject({ code: 'calendly_not_allowed' });
    fetchMock.mockResolvedValueOnce(reply(401));
    await expect(createCalendlySubscription(input)).rejects.toMatchObject({ code: 'calendly_token_invalid' });
    fetchMock.mockResolvedValueOnce(reply(200, {}));
    await expect(createCalendlySubscription(input)).rejects.toMatchObject({ code: 'calendly_unavailable' });
  });
  it('never puts the token in an error', async () => {
    fetchMock.mockRejectedValueOnce(new Error(`bad header ${input.accessToken}`));
    const error = await createCalendlySubscription(input).catch((e: unknown) => e) as CalendlyConnectError;
    expect(error).toBeInstanceOf(CalendlyConnectError);
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`).not.toContain(input.accessToken);
  });
});

describe('deleteCalendlySubscription', () => {
  it('sends the token to Calendly only, and never throws', async () => {
    fetchMock.mockRejectedValueOnce(new Error('down'));
    await deleteCalendlySubscription(input.accessToken, SUB);
    await deleteCalendlySubscription(input.accessToken, 'https://evil.example/webhook_subscriptions/1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(SUB);
  });
});
