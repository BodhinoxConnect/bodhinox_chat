// The hand-off page's button: several presses and windows, one finish, and what is said when an answer is refused or lost.
import { describe, expect, it, vi } from 'vitest';
import { handoffProblem, metaAdsFlow, type HandoffState } from './meta-ads-flow';

/** A page with Facebook windows the test answers by hand, in any order. */
function setup({ csrf = 'held' as string | null, answer = async (): Promise<Response> => Response.json({ ok: true }) } = {}) {
  const windows: { signIn: (token: string | null) => void; fail: () => void }[] = [];
  const states: HandoffState[] = [];
  const post = vi.fn<(body: Record<string, string>, csrf: string | null) => Promise<Response>>(async (body) => (body.step === 'start' ? Response.json({ csrf: 'fresh' }) : answer()));
  const press = metaAdsFlow({ code: 'the-code', csrf, post, show: (state) => { states.push(state); },
    login: () => new Promise((resolve, reject) => { windows.push({ signIn: resolve, fail: () => reject(new Error('sdk')) }); }) });
  const finishes = () => post.mock.calls.filter(([body]) => body.step === 'finish');
  return { press, windows, post, finishes, last: () => states.at(-1) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the button', () => {
  it('spends the code once and finishes with the csrf value it got', async () => {
    const p = setup({ csrf: null });
    const first = p.press();
    await settle();
    p.windows[0].signIn(null);
    await first;
    expect(p.last()).toEqual({ step: 'ready', problem: 'cancelled' });
    const second = p.press();
    p.windows[1].signIn('token');
    await second;
    expect(p.post.mock.calls).toEqual([
      [{ step: 'start', purpose: 'meta_ads', code: 'the-code' }, null],
      [{ step: 'finish', purpose: 'meta_ads', accessToken: 'token' }, 'fresh'],
    ]);
    expect(p.last()).toEqual({ step: 'done' });
  });

  it('takes the token of the first window after a second press', async () => {
    const p = setup();
    void p.press(); void p.press();
    p.windows[0].signIn('from-the-first');
    await settle();
    expect(p.finishes()).toEqual([[{ step: 'finish', purpose: 'meta_ads', accessToken: 'from-the-first' }, 'held']]);
    // The other window, closed or signed in later, changes nothing.
    p.windows[1].signIn(null);
    await settle();
    expect(p.last()).toEqual({ step: 'done' });
  });

  it('sends one finish when both windows sign in, also while the first is still being sent', async () => {
    let done!: (response: Response) => void;
    const p = setup({ answer: () => new Promise((resolve) => { done = resolve; }) });
    void p.press(); void p.press();
    p.windows[1].signIn('second');
    await settle();
    p.windows[0].signIn('first');
    await settle();
    expect(p.last()).toEqual({ step: 'connecting' });
    done(Response.json({ ok: true }));
    await settle();
    expect(p.finishes()).toHaveLength(1);
    expect(p.last()).toEqual({ step: 'done' });
  });

  it('ignores an older window that was closed, and one whose script failed', async () => {
    const p = setup();
    void p.press(); void p.press(); void p.press();
    p.windows[0].signIn(null);
    p.windows[1].fail();
    await settle();
    expect(p.last()).toEqual({ step: 'waiting' });
    p.windows[2].fail();
    await settle();
    expect(p.last()).toEqual({ step: 'ready', problem: 'sdk' });
    expect(p.finishes()).toEqual([]);
  });

  it('allows another try after a refusal', async () => {
    const answers = [Response.json({ error: 'meta_error' }, { status: 502 }), Response.json({ ok: true })];
    const p = setup({ answer: async () => answers.shift()! });
    void p.press(); void p.press();
    p.windows[1].signIn('one');
    await settle();
    // A window from before the refusal starts nothing on its own; a new press does.
    p.windows[0].signIn('late');
    await settle();
    expect(p.finishes()).toHaveLength(1);
    expect(p.last()).toEqual({ step: 'ready', problem: 'generic' });
    void p.press();
    p.windows[2].signIn('two');
    await settle();
    expect(p.finishes()).toHaveLength(2);
    expect(p.last()).toEqual({ step: 'done' });
  });

  it('asks to check the app when the answer to the finish is lost, and not when only the start was', async () => {
    const p = setup({ answer: async () => { throw new TypeError('network'); } });
    void p.press();
    p.windows[0].signIn('token');
    await settle();
    expect(p.last()).toEqual({ step: 'ready', problem: 'unclear' });

    const s = setup({ csrf: null });
    s.post.mockRejectedValueOnce(new TypeError('network'));
    await s.press();
    expect(s.last()).toEqual({ step: 'ready', problem: 'generic' });
    expect(s.windows).toEqual([]);
  });
});

it('maps every refusal to a plain text', () => {
  const finish = (status: number, body: Record<string, string> = {}) => handoffProblem('finish', status, body);
  for (const status of [401, 404, 410]) expect(finish(status, { error: 'handoff_ended' })).toBe('ended');
  expect(finish(402, { error: 'not_available' })).toBe('notAvailable');
  expect(finish(503, { error: 'meta_ads_not_enabled' })).toBe('notAvailable');
  expect(finish(403, { error: 'text', code: 'demo_workspace' })).toBe('notAvailable');
  expect(finish(403, { error: 'ip_not_allowed' })).toBe('notAvailable');
  expect(finish(403, { error: 'Forbidden' })).toBe('notAdmin');
  expect(finish(409, { error: 'already_connected' })).toBe('alreadyConnected');
  expect(finish(409, { error: 'token_invalid' })).toBe('generic');
  expect(finish(429)).toBe('rateLimited');
  expect(finish(502, { error: 'meta_error' })).toBe('generic');
  // The server, or something in front of it, failed: the connection may have been made.
  for (const status of [500, 502, 503, 504]) expect(finish(status)).toBe('unclear');
  expect(handoffProblem('start', 500, {})).toBe('generic');
});
