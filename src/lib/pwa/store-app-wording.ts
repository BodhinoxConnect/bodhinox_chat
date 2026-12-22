// Inside the Android app nothing may ask to buy or upgrade a plan (store-app.ts). Each message below is
// shown as the neutral one beside it. store-app-wording.test.ts fails when a new message asks to upgrade
// and is neither listed here nor hidden there.

type Messages = Record<string, unknown>;

export const STORE_APP_WORDING: Readonly<Record<string, string>> = {
  'Analytics.reports.schedules.paused.plan': 'StoreApp.notIncluded',
  'Appointments.locations.limitReachedGeneric': 'StoreApp.limitReached',
  'Appointments.staff.limitReachedGeneric': 'StoreApp.limitReached',
  'Appointments.upgrade': 'StoreApp.notIncluded',
  'Billing.trial.ended': 'StoreApp.trialEnded',
  'Billing.trial.paused': 'StoreApp.trialPaused',
  'Broadcasts.detail.heldPlanHint': 'StoreApp.notIncluded',
  'Channels.errors.plan_required': 'StoreApp.notIncluded',
  'Commerce.catalogue.csv.jobErrors.plan_limit': 'StoreApp.limitReached',
  'Commerce.catalogue.platform.jobErrors.plan_limit': 'StoreApp.limitReached',
  'Instagram.quickAutomations.errors.planRequired': 'StoreApp.notIncluded',
  'Plan.lockedBody': 'StoreApp.notIncluded',
  'Plan.lockedNoticeBody': 'StoreApp.notIncluded',
  'Settings.aiConfig.setup.managedNoPlan': 'StoreApp.notIncluded',
  'Settings.plan.meters.reached': 'StoreApp.limitReached',
  'Settings.plan.policies.hard_addon': 'Settings.plan.policies.hard',
  'Settings.plan.upgradeHint': 'StoreApp.billing',
  'Settings.plan.upgradeHintBilling': 'StoreApp.billing',
  'Settings.privacy.deleteWorkspace.cancelled': 'StoreApp.deletionCancelled',
  'Validation.billing.suspended': 'StoreApp.refused',
  'Webchat.errors.plan_limit': 'StoreApp.limitReached',
  'Webchat.settings.limitReached': 'StoreApp.limitReached',
};

export function messageAt(messages: Messages, path: string): string | undefined {
  let node: unknown = messages;
  for (const key of path.split('.')) node = node && typeof node === 'object' ? (node as Messages)[key] : undefined;
  return typeof node === 'string' ? node : undefined;
}

/** A copy of the catalogue with the neutral wording; the input is not changed. A message either side lacks is left alone. */
export function withStoreAppWording(messages: Messages): Messages {
  const out: Messages = { ...messages };
  const copied = new Set<string>();
  for (const [path, source] of Object.entries(STORE_APP_WORDING)) {
    const text = messageAt(messages, source);
    if (text === undefined || messageAt(messages, path) === undefined) continue;
    const keys = path.split('.');
    let node = out;
    for (let i = 0; i < keys.length - 1; i++) {
      const at = keys.slice(0, i + 1).join('.');
      if (!copied.has(at)) {
        node[keys[i]] = { ...(node[keys[i]] as Messages) };
        copied.add(at);
      }
      node = node[keys[i]] as Messages;
    }
    node[keys[keys.length - 1]] = text;
  }
  return out;
}

/**
 * A failed answer of our API with the server's "Upgrade to ..." text replaced, for screens that show it as
 * it came. A 402 with another code (workspace suspended by support, closing, demo) keeps its own message.
 */
export async function neutralRefusal(response: Response, refused: string | undefined): Promise<Response> {
  if (response.ok || !refused || !response.headers.get('content-type')?.includes('json')) return response;
  const body = await response.clone().json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  if (!body || typeof body !== 'object') return response;
  const nested = body.error && typeof body.error === 'object' ? (body.error as { code?: unknown; message?: unknown }) : null;
  const code = nested ? nested.code : body.code;
  const planRefusal = response.status === 402 && (code === undefined || code === 'plan_limit');
  const neutral = (text: unknown) => {
    // A bare code ("plan_limit") is translated by the screen, not shown.
    if (typeof text !== 'string' || !/\s/.test(text)) return text;
    return planRefusal ? refused : text.replace('Upgrade or restore it', 'Restore it');
  };
  const next = nested ? { ...body, error: { ...nested, message: neutral(nested.message) } } : { ...body, error: neutral(body.error) };
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify(next), { status: response.status, statusText: response.statusText, headers });
}
