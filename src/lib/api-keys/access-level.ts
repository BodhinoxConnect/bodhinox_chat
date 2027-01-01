// Backlog 290: the access level of an API key, a ceiling on top of its scopes. A key without a level is bound by its scopes alone.
//
// The level is checked in requireApiKey for every /api/v1 call. Reading is GET and HEAD; every other route is named here with the
// lowest level that may call it, and one that is not named is refused, so a new route is closed until someone decides.
// A change that can start the workspace's own rules (tags and contact fields start automations and flows, which send) needs 'send'.

export const API_ACCESS_LEVELS = ['read', 'prepare', 'send'] as const;
export type ApiAccessLevel = (typeof API_ACCESS_LEVELS)[number];

export const isApiAccessLevel = (value: unknown): value is ApiAccessLevel => (API_ACCESS_LEVELS as readonly unknown[]).includes(value);

/** 'never': no key with a level, because the route sends and has no prepare step. */
export const ROUTE_LEVELS: Readonly<Record<string, ApiAccessLevel | 'never'>> = {
  // Reads that are a POST.
  'POST /api/v1/contacts/lookup': 'read',
  'POST /api/v1/token': 'read',
  // Previews: nothing is sent and nothing but the preview's own record is written.
  'POST /api/v1/messages/prepare': 'prepare',
  'POST /api/v1/conversations/:id/messages/prepare': 'prepare',
  'POST /api/v1/broadcasts/prepare': 'prepare',
  // Changes that start no rule of the workspace (with tags, POST /contacts needs 'send': refuseTagsBelowSend).
  'POST /api/v1/contacts': 'prepare',
  'POST /api/v1/contacts/bulk': 'prepare',
  'POST /api/v1/lists/:id/contacts': 'prepare',
  'POST /api/v1/media': 'prepare',
  'DELETE /api/v1/media/:id': 'prepare',
  // Changes that can start a rule, and where customer events are delivered.
  'PATCH /api/v1/contacts/:id': 'send',
  'POST /api/v1/contacts/:id/tags': 'send',
  'DELETE /api/v1/contacts/:id/tags': 'send',
  'POST /api/v1/webhooks': 'send',
  'PATCH /api/v1/webhooks/:id': 'send',
  'DELETE /api/v1/webhooks/:id': 'send',
  // Sends: each takes a confirmation from its prepare route (lib/api/v1/confirmations).
  'POST /api/v1/messages': 'send',
  'POST /api/v1/conversations/:id/messages': 'send',
  'POST /api/v1/broadcasts': 'send',
  'POST /api/v1/broadcasts/:id/recipients': 'never',
  'POST /api/v1/contacts/:id/flows': 'never',
  'POST /api/v1/calls/permissions/request': 'never',
};

const ROUTES = Object.entries(ROUTE_LEVELS).map(([route, level]) => {
  const [method, template] = route.split(' ');
  return { method, path: new RegExp(`^${template.replace(/:\w+/g, '[^/]+')}/?$`), level };
});

/** Why a key with this level may not make the call, or null when it may. */
export function levelRefusal(level: string, method: string, path: string): string | null {
  const verb = method.toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return null;
  const needed = ROUTES.find((route) => route.method === verb && route.path.test(path))?.level ?? 'never';
  if (needed === 'never') return 'API keys with an access level cannot use this endpoint';
  // An unknown level has index -1: it may read, nothing else.
  return API_ACCESS_LEVELS.indexOf(level as ApiAccessLevel) >= API_ACCESS_LEVELS.indexOf(needed) ? null
    : `This API key's access level is '${level}'; this endpoint needs '${needed}'`;
}
