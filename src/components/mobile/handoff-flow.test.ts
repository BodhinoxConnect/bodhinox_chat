// The hand-off page's button: several presses and windows, one finish, and what is said when an answer is refused or lost.
import { describe, expect, it, vi } from 'vitest';
import { handoffFlow, handoffProblem, type HandoffLogin, type HandoffState } from './handoff-flow';

/** A page with Facebook windows the test answers by hand, in any order. */
function setup({ csrf = 'held' as string | null, answer = async (): Promise<Response> => Response.json({ ok: true }) } = {}) {
  const windows: { signIn: (token: string | null) => void; fail: () => void }[] = [];
  const states: HandoffState[] = [];
  const post = vi.fn<(body: Record<string, string>, csrf: string | null) => Promise<Response>>(async (body) => (body.step === 'start' ? Response.json({ csrf: 'fresh' }) : answer()));
  const { press } = handoffFlow({ purpose: 'meta_ads', code: 'the-code', csrf, post, show: (state) => { states.push(state); },
    login: () => new Promise((resolve, reject) => {
      windows.push({ signIn: (token) => resolve(token ? { accessToken: token } : 'cancelled'), fail: () => reject(new Error('sdk')) });
    }) });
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

describe('a WhatsApp number', () => {
  const signup = { code: 'c1', waba_id: '555', phone_number_id: '777' };
  const mismatch = () => Response.json({ error: 'text', code: 'pinMismatch', step: 'register', config_id: 'row' }, { status: 400 });
  /** One press per given window result; the answers come in order. */
  function page(answers: (() => Response)[], login: HandoffLogin = signup) {
    const states: HandoffState[] = [], pins: string[] = [];
    const post = vi.fn<(body: Record<string, string>, csrf: string | null) => Promise<Response>>(async () => answers.shift()!());
    const flow = handoffFlow({ purpose: 'whatsapp_signup', code: 'the-code', csrf: 'held', post, login: async () => login,
      show: (state) => { states.push(state); }, showPin: (pin) => { pins.push(pin); } });
    return { ...flow, pins, sent: () => post.mock.calls.map(([body]) => body), last: () => states.at(-1) };
  }
  const finish = { step: 'finish', purpose: 'whatsapp_signup' };

  it('finishes with the number and the typed PIN, and shows a PIN the server set', async () => {
    const p = page([() => Response.json({ ok: true, pin: '012345' })]);
    await p.press();
    expect(p.sent()).toEqual([{ ...finish, ...signup }]);
    expect(p.pins).toEqual(['012345']);
    expect(p.last()).toEqual({ step: 'done' });

    const typed = page([() => Response.json({ ok: true })]);
    await typed.press({ pin: '246810' });
    expect(typed.sent()).toEqual([{ ...finish, ...signup, pin: '246810' }]);
    expect(typed.pins).toEqual([]);
  });

  it('asks for the PIN after pinMismatch or pinLocked and retries the saved number, without a new sign-up', async () => {
    const p = page([mismatch,
      () => Response.json({ code: 'pinLocked', config_id: 'row' }, { status: 429 }),
      () => Response.json({ error: 'slow down' }, { status: 429 }),
      () => Response.json({ ok: true })]);
    await p.press();
    expect(p.last()).toEqual({ step: 'pin', problem: 'pinMismatch' });
    await p.sendPin('111111');
    expect(p.last()).toEqual({ step: 'pin', problem: 'pinLocked' });
    // Any other refusal keeps the PIN box: the number is still saved.
    await p.sendPin('222222');
    expect(p.last()).toEqual({ step: 'pin', problem: 'rateLimited' });
    await p.sendPin('333333');
    expect(p.last()).toEqual({ step: 'done' });
    expect(p.sent().slice(1)).toEqual(['111111', '222222', '333333'].map((pin) => ({ ...finish, config_id: 'row', pin })));
  });

  it('starts again when the saved number is gone, and sends no PIN without one', async () => {
    const p = page([mismatch, () => Response.json({ code: 'notFound' }, { status: 404 })]);
    await p.sendPin('111111');
    expect(p.sent()).toEqual([]);
    await p.press();
    await p.sendPin('111111');
    expect(p.last()).toEqual({ step: 'ready', problem: 'generic' });
  });

  it('shows a PIN that comes with a refusal, and says to check the app when an answer is lost', async () => {
    const p = page([() => Response.json({ code: 'saveFailed', pin: '999999' }, { status: 500 }), () => { throw new TypeError('network'); }]);
    await p.press();
    expect(p.pins).toEqual(['999999']);
    expect(p.last()).toEqual({ step: 'ready', problem: 'generic' });
    await p.press();
    expect(p.last()).toEqual({ step: 'ready', problem: 'unclear' });
  });

  it('sends nothing when the window gave no number', async () => {
    for (const reason of ['noNumber', 'bizApp', 'cancelled'] as const) {
      const p = page([], reason);
      await p.press();
      expect(p.last()).toEqual({ step: 'ready', problem: reason });
      expect(p.sent()).toEqual([]);
    }
  });

  it('maps its refusals', () => {
    const problem = (status: number, body: Record<string, string>) => handoffProblem('finish', status, body, 'whatsapp_signup');
    expect(problem(402, { error: 'not_available' })).toBe('numberLimit');
    expect(problem(403, { error: 'text', code: 'demo_workspace' })).toBe('notAvailable');
    expect(problem(503, { code: 'notConfigured' })).toBe('notAvailable');
    expect(problem(409, { code: 'numberLinkedElsewhere' })).toBe('linkedElsewhere');
    expect(problem(409, { code: 'wabaLinkedElsewhere' })).toBe('linkedElsewhere');
    expect(problem(400, { code: 'wabaMismatch' })).toBe('noNumber');
    expect(problem(502, { code: 'registerFailed' })).toBe('notFinished');
    expect(problem(502, { code: 'subscribeFailed' })).toBe('notFinished');
    expect(problem(400, { code: 'codeExchangeFailed' })).toBe('generic');
    expect(problem(502, {})).toBe('unclear');
    expect(problem(401, { error: 'handoff_ended' })).toBe('ended');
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

describe('an integration', () => {
  function page(answer: () => Response | Promise<Response>) {
    const states: HandoffState[] = [], sent: unknown[] = [], left: string[] = [];
    const { press } = handoffFlow({ purpose: 'integration', code: 'the-code', csrf: 'held', show: (state) => { states.push(state); }, leave: (url) => { left.push(url); },
      post: async (body) => { sent.push(body); return answer(); } });
    return { press, sent, left, last: () => states.at(-1) };
  }
  it('sends what was typed and goes to the service, without saying that it is done', async () => {
    const p = page(() => Response.json({ url: 'https://service.example/authorize' }));
    await p.press({ shop: 'my-store' });
    expect(p.sent).toEqual([{ step: 'finish', purpose: 'integration', shop: 'my-store' }]);
    expect(p.left).toEqual(['https://service.example/authorize']);
    expect(p.last()).toEqual({ step: 'connecting' });
  });
  it.each([[400, { error: 'invalid_shop' }, 'invalidShop'], [402, { error: 'not_available' }, 'notAvailable'], [503, { error: 'not_available' }, 'notAvailable'],
    [403, { error: 'Forbidden' }, 'notAdmin'], [429, {}, 'rateLimited'], [500, {}, 'generic']])('stays and says why for %i %o', async (status, body, problem) => {
    const p = page(() => Response.json(body, { status }));
    await p.press();
    expect(p.last()).toEqual({ step: 'ready', problem });
    expect(p.left).toEqual([]);
  });
  it('says nothing was connected when the answer is lost, and ends with the link', async () => {
    const lost = page(() => Promise.reject(new Error('offline')));
    await lost.press();
    expect(lost.last()).toEqual({ step: 'ready', problem: 'generic' });
    const ended = page(() => Response.json({ error: 'handoff_ended' }, { status: 401 }));
    await ended.press();
    expect(ended.last()).toEqual({ step: 'ended' });
  });
});
