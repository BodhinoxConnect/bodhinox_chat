/**
 * Browser path -> route template for error reports (v1.1-b). Isomorphic: no node imports.
 *
 * Public pages carry tokens and slugs in the path (/my-booking/<token>, /unsubscribe/<token>,
 * /join/<code>, /s/<handle>, /w/<slug>), so a path is never reported raw. Only the first segment is
 * kept (when it looks like a plain route word); later segments are kept only under the signed-in
 * dashboard roots (the protectedPaths words in src/proxy.ts, copied here) and only when they are
 * plain route words too. Everything else becomes :id.
 */
export const DASHBOARD_ROOTS: ReadonlySet<string> = new Set([
  'dashboard', 'analytics', 'inbox', 'contacts', 'pipelines', 'broadcasts', 'ads', 'automations', 'automation',
  'flows', 'forms', 'templates', 'commerce', 'agents', 'calling-agent', 'appointments', 'notifications', 'workspaces', 'reports',
  'settings', 'support', 'whatsapp', 'instagram', 'platform', 'tickets',
]);

const ROUTE_WORD = /^[a-z][a-z-]{0,30}$/;
const MAX_SEGMENTS = 6;

export function clientRouteTemplate(pathname: string): string {
  const path = typeof pathname === 'string' ? pathname.split(/[?#]/, 1)[0] : '';
  const segments = path.split('/').filter(Boolean).slice(0, MAX_SEGMENTS);
  if (!segments.length) return '/';
  const first = ROUTE_WORD.test(segments[0]) ? segments[0] : ':x';
  const dashboard = DASHBOARD_ROOTS.has(first);
  const rest = segments.slice(1).map((segment) => (dashboard && ROUTE_WORD.test(segment) ? segment : ':id'));
  return `/${[first, ...rest].join('/')}`;
}
