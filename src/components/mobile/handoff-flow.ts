// What the hand-off page's button does, apart from how it looks (handoff-panel.tsx), so each case is tested without a browser.

export type HandoffProblem = 'cancelled' | 'sdk' | 'notAvailable' | 'notAdmin' | 'alreadyConnected' | 'rateLimited' | 'unclear' | 'generic'
  // WhatsApp only.
  | 'numberLimit' | 'noNumber' | 'bizApp' | 'bizAppWebsite' | 'linkedElsewhere' | 'notFinished' | 'pinMismatch' | 'pinLocked'
  // Shopify only.
  | 'invalidShop';
export type HandoffState =
  /** 'pin': the number is saved and waits for its own two-step PIN. */
  | { step: 'ready' | 'pin'; problem?: HandoffProblem }
  | { step: 'opening' | 'waiting' | 'connecting' | 'done' | 'ended' };
/** What a Facebook window gave: the fields to finish with, or why there are none. */
export type HandoffLogin = Record<string, string> | HandoffProblem;
type Step = 'start' | 'finish';
type HandoffPurpose = 'meta_ads' | 'whatsapp_signup' | 'integration';

const SIGNUP_PROBLEM: Record<string, HandoffProblem> = {
  notConfigured: 'notAvailable', numberNotAccessible: 'noNumber', wabaMismatch: 'noNumber',
  numberLinkedElsewhere: 'linkedElsewhere', wabaLinkedElsewhere: 'linkedElsewhere',
  subscribeFailed: 'notFinished', registerFailed: 'notFinished', pinMismatch: 'pinMismatch', pinLocked: 'pinLocked',
};

/** What the page says for a refusal of the completion route; 'ended' closes the page for good. */
export function handoffProblem(step: Step, status: number, body: { error?: unknown; code?: unknown }, purpose: HandoffPurpose = 'meta_ads'): HandoffProblem | 'ended' {
  // Every refusal of the WhatsApp connect has a code, also with a 404 or a 5xx, so nothing about it is unclear.
  if (typeof body.code === 'string' && body.code !== 'demo_workspace') return SIGNUP_PROBLEM[body.code] ?? 'generic';
  if (status === 401 || status === 404 || status === 410) return 'ended';
  if (status === 402 && purpose === 'whatsapp_signup') return 'numberLimit';
  if (status === 402 || body.error === 'meta_ads_not_enabled' || body.error === 'not_available' || body.code === 'demo_workspace' || body.error === 'ip_not_allowed') return 'notAvailable';
  if (status === 403) return 'notAdmin';
  if (body.error === 'already_connected') return 'alreadyConnected';
  if (body.error === 'invalid_shop') return 'invalidShop';
  if (status === 429) return 'rateLimited';
  // An integration is connected by its callback, never by this answer.
  if (purpose === 'integration') return 'generic';
  // Any other server error, or one from in front of the server, may come after the connection was made.
  return step === 'finish' && status >= 500 && body.error !== 'meta_error' ? 'unclear' : 'generic';
}

/** The page's two actions: `press` for the button, `sendPin` for the PIN of a saved number ('pin' state). */
export function handoffFlow({ purpose, code, csrf, post, login = async () => ({}), leave, show, showPin }: {
  purpose: HandoffPurpose;
  code: string;
  /** Set when this browser already spent the code (a reload in the middle). */
  csrf: string | null;
  post: (body: Record<string, string>, csrf: string | null) => Promise<Response>;
  /** Opens Facebook's window; throws when it could not load. An integration has none: it signs in on another page. */
  login?: () => Promise<HandoffLogin>;
  /** Integrations: goes to the service's sign-in page. */
  leave?: (url: string) => void;
  show: (state: HandoffState) => void;
  /** A PIN the server just set, in a success or a refusal. It is never given again. */
  showPin?: (pin: string) => void;
}): { press: (fields?: Record<string, string>) => Promise<void>; sendPin: (pin: string) => Promise<void> } {
  let held = csrf;
  let newest = 0;
  /** The newest press when a token was sent: windows opened up to then are answered, so no second token goes out. */
  let answered = 0;
  /** The saved number whose registration needs its PIN. */
  let configId: string | null = null;

  const call = async (step: Step, body: Record<string, string>): Promise<Record<string, unknown> | null> => {
    const res = await post({ step, purpose, ...body }, held);
    const json = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (typeof json.pin === 'string') showPin?.(json.pin);
    if (res.ok) return json;
    if (typeof json.config_id === 'string') configId = json.config_id;
    // The saved number is gone: only a new sign-up helps.
    else if (json.code === 'notFound') configId = null;
    const problem = handoffProblem(step, res.status, json, purpose);
    show(problem === 'ended' ? { step: 'ended' } : { step: configId ? 'pin' : 'ready', problem });
    return null;
  };

  const finish = async (body: Record<string, string>) => {
    show({ step: 'connecting' });
    try {
      const answer = await call('finish', body);
      if (typeof answer?.url === 'string') leave?.(answer.url);
      else if (answer) show({ step: 'done' });
    } catch {
      // The answer was lost, not the request: the server may have connected.
      show({ step: configId ? 'pin' : 'ready', problem: purpose === 'integration' ? 'generic' : 'unclear' });
    }
  };

  const press = async (fields?: Record<string, string>) => {
    const turn = ++newest;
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
    const given = await login().catch(() => 'sdk' as const);
    // The first window that signs in counts, whichever press opened it.
    if (turn <= answered) return;
    if (typeof given === 'string') {
      // An older window that was closed says nothing about the newest one.
      if (turn === newest) show({ step: 'ready', problem: given });
      return;
    }
    answered = newest;
    await finish({ ...given, ...fields });
  };

  return { press, sendPin: async (pin) => { if (configId) await finish({ config_id: configId, pin }); } };
}
