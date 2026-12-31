// What the hand-off page's button does, apart from how it looks (meta-ads-handoff.tsx), so each case is tested without a browser.

export type HandoffProblem = 'cancelled' | 'sdk' | 'notAvailable' | 'notAdmin' | 'alreadyConnected' | 'rateLimited' | 'unclear' | 'generic';
export type HandoffState = { step: 'ready'; problem?: HandoffProblem } | { step: 'opening' | 'waiting' | 'connecting' | 'done' | 'ended' };
type Step = 'start' | 'finish';

/** What the page says for a refusal of the completion route; 'ended' closes the page for good. */
export function handoffProblem(step: Step, status: number, body: { error?: unknown; code?: unknown }): HandoffProblem | 'ended' {
  if (status === 401 || status === 404 || status === 410) return 'ended';
  if (status === 402 || body.error === 'meta_ads_not_enabled' || body.code === 'demo_workspace' || body.error === 'ip_not_allowed') return 'notAvailable';
  if (status === 403) return 'notAdmin';
  if (body.error === 'already_connected') return 'alreadyConnected';
  if (status === 429) return 'rateLimited';
  // Any other server error, or one from in front of the server, may come after the connection was made.
  return step === 'finish' && status >= 500 && body.error !== 'meta_error' ? 'unclear' : 'generic';
}

/** Returns the button's action. `login` gives Facebook's token, null when its window was closed, and throws when it could not load. */
export function metaAdsFlow({ code, csrf, post, login, show }: {
  code: string;
  /** Set when this browser already spent the code (a reload in the middle). */
  csrf: string | null;
  post: (body: Record<string, string>, csrf: string | null) => Promise<Response>;
  login: () => Promise<string | null>;
  show: (state: HandoffState) => void;
}): () => Promise<void> {
  let held = csrf;
  let newest = 0;
  /** The newest press when a token was sent: windows opened up to then are answered, so no second token goes out. */
  let answered = 0;

  const call = async (step: Step, body: Record<string, string>): Promise<Record<string, unknown> | null> => {
    const res = await post({ step, purpose: 'meta_ads', ...body }, held);
    const json = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (res.ok) return json;
    const problem = handoffProblem(step, res.status, json);
    show(problem === 'ended' ? { step: 'ended' } : { step: 'ready', problem });
    return null;
  };

  return async () => {
    const press = ++newest;
    if (!held) {
      show({ step: 'opening' });
      try {
        const started = await call('start', { code });
        if (!started) return;
        if (typeof started.csrf !== 'string') throw new Error('no csrf value');
        held = started.csrf;
      } catch {
        return show({ step: 'ready', problem: 'generic' });
      }
    }
    show({ step: 'waiting' });
    const token = await login().catch(() => undefined);
    // The first window that signs in counts, whichever press opened it.
    if (press <= answered) return;
    if (!token) {
      // An older window that was closed says nothing about the newest one.
      if (press === newest) show({ step: 'ready', problem: token === undefined ? 'sdk' : 'cancelled' });
      return;
    }
    answered = newest;
    show({ step: 'connecting' });
    try {
      if (await call('finish', { accessToken: token })) show({ step: 'done' });
    } catch {
      // The answer was lost, not the request: the server may have connected.
      show({ step: 'ready', problem: 'unclear' });
    }
  };
}
