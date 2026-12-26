import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { plivoNumbers } from './plivo';

// Not real: no test in this repository holds a Plivo credential.
const credentials = { authId: 'MATESTTESTTESTTEST00', authToken: 'test-plivo-token-000000000000000000000000' };
const SUB = 'SATESTTESTTESTTEST01', OTHER = 'SATESTTESTTESTTEST02', APPLICATION = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', NUMBER = '912212345678';
const ACCOUNT = `https://api.plivo.com/v1/Account/${credentials.authId}`;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** Plivo gives this answer to everything. */
function plivo(answer: () => Response | Promise<Response>) {
  const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => answer());
  return { fetcher, provider: plivoNumbers(credentials, fetcher as unknown as typeof fetch)! };
}
const application = (change: object = {}) => ({ api_id: 'x', compliance: { compliance_id: APPLICATION, alias: 'Test Traders', status: 'accepted', ...change } });

let logged: unknown[][];
beforeEach(() => {
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
});
afterEach(() => { vi.restoreAllMocks(); expect(logged).toEqual([]); });

it('is not configured without both credentials or on staging', () => {
  const keys = { PLIVO_AUTH_ID: credentials.authId, PLIVO_AUTH_TOKEN: credentials.authToken };
  vi.stubEnv('APP_ENV', '');
  try {
    for (const [name, value] of Object.entries(keys)) vi.stubEnv(name, value);
    expect(plivoNumbers()).not.toBeNull();
    vi.stubEnv('APP_ENV', 'staging');
    expect(plivoNumbers()).toBeNull();
    vi.stubEnv('APP_ENV', '');
    vi.stubEnv('PLIVO_AUTH_TOKEN', '');
    expect(plivoNumbers()).toBeNull();
  } finally { vi.unstubAllEnvs(); }
});

describe('the application', () => {
  it('is asked for at the constant host, for the sub-account, with the main credentials', async () => {
    const { fetcher, provider } = plivo(() => json(application()));
    expect(await provider.kyc(SUB, APPLICATION)).toEqual({ status: 'accepted' });
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe(`${ACCOUNT}/PhoneNumber/Compliance/${APPLICATION}?subaccount=${SUB}`);
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    expect((init.headers as Record<string, string>).authorization)
      .toBe(`Basic ${Buffer.from(`${credentials.authId}:${credentials.authToken}`).toString('base64')}`);
  });
  it.each(['draft', 'submitted', 'accepted', 'rejected', 'suspended', 'expired'])('%s is a state', async (status) => {
    expect(await plivo(() => json(application({ status, subaccount: SUB }))).provider.kyc(SUB, APPLICATION)).toEqual({ status });
  });
  it.each([
    ['another state', application({ status: 'approved' })], ['no state', application({ status: undefined })],
    ['another application', application({ compliance_id: 'b1b2c3d4-e5f6-7890-abcd-ef1234567890' })], ['another sub-account', application({ subaccount: OTHER })],
    ['no application', { api_id: 'x' }], ['null', { compliance: null }], ['a list', []],
  ])('%s is a bad reply', async (_name, body) => {
    expect(await plivo(() => json(body)).provider.kyc(SUB, APPLICATION)).toEqual({ error: 'bad_reply' });
  });
  it('is not found only when Plivo says so', async () => {
    expect(await plivo(() => json({ api_id: 'x', error: 'not found' }, 404)).provider.kyc(SUB, APPLICATION)).toBe('not_found');
  });
  it('asks nothing with an id that would change the address', async () => {
    const { fetcher, provider } = plivo(() => json(application()));
    for (const [sub, id] of [['../Number', APPLICATION], [SUB, '../../Number/1'], [SUB, `${APPLICATION}?x=1`], ['', APPLICATION]])
      expect(await provider.kyc(sub, id)).toEqual({ error: 'bad_reply' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('the number', () => {
  it('names the sub-account that holds it, under either documented field name', async () => {
    const { fetcher, provider } = plivo(() => json({ number: NUMBER, sub_account: SUB }));
    expect(await provider.number(NUMBER)).toEqual({ subaccountId: SUB });
    expect(fetcher.mock.calls[0][0]).toBe(`${ACCOUNT}/Number/${NUMBER}/`);
    expect(await plivo(() => json({ number: `+${NUMBER}`, subaccount: SUB })).provider.number(NUMBER)).toEqual({ subaccountId: SUB });
    expect(await plivo(() => json({ number: NUMBER, sub_account: null })).provider.number(NUMBER)).toEqual({ subaccountId: null });
  });
  it.each([
    ['another number', { number: '912212345679', sub_account: SUB }], ['no number', { sub_account: SUB }], ['no owner named', { number: NUMBER }],
    ['an address as owner', { number: NUMBER, sub_account: `/v1/Account/${SUB}/` }], ['two owners', { number: NUMBER, sub_account: SUB, subaccount: OTHER }],
  ])('%s is a bad reply', async (_name, body) => {
    expect(await plivo(() => json(body)).provider.number(NUMBER)).toEqual({ error: 'bad_reply' });
  });
  it('is not ours only after a 404 of the API itself', async () => {
    expect(await plivo(() => json({ api_id: 'x', error: 'not found' }, 404)).provider.number(NUMBER)).toBe('not_ours');
    for (const body of ['', '<html>Not Found</html>', '"not found"', '[]', 'null'])
      expect(await plivo(() => new Response(body, { status: 404 })).provider.number(NUMBER)).toEqual({ error: 'unavailable' });
  });
  it('asks nothing for something that is not a number', async () => {
    const { fetcher, provider } = plivo(() => json({}));
    for (const phone of ['', `+${NUMBER}`, '../Call', '0221234567']) expect(await provider.number(phone)).toEqual({ error: 'bad_reply' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('turns every failure into one word', async () => {
  for (const [answer, error] of [
    [() => json({ error: credentials.authId }, 401), 'sign_in_failed'], [() => json({}, 403), 'sign_in_failed'], [() => json({}, 429), 'too_many'],
    [() => json({}, 500), 'unavailable'], [() => json({}, 400), 'unavailable'], [() => { throw new Error(ACCOUNT); }, 'unavailable'],
    [() => new Response('not json'), 'bad_reply'], [() => new Response('x'.repeat(256 * 1024 + 1)), 'bad_reply'],
  ] as const) {
    expect(await plivo(answer).provider.kyc(SUB, APPLICATION)).toEqual({ error });
    expect(await plivo(answer).provider.number(NUMBER)).toEqual({ error });
  }
});

it('the fake is never imported by production code', () => {
  const src = join(process.cwd(), 'src');
  const importing = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && readFileSync(join(src, file), 'utf8').includes('/fake-provider\''));
  expect(importing).toEqual([]);
});
