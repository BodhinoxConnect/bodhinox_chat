import type { Instrumentation } from 'next';

/**
 * Next.js instrumentation (v1.1-b): error reporting for the web process. Off unless
 * ERROR_TRACKING_ENABLED=true with an https ERROR_TRACKING_DSN (src/lib/ops/error-report.ts); off,
 * nothing is loaded beyond that module and nothing is sent. Node runtime only.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { initErrorReporting } = await import('@/lib/ops/error-report');
  await initErrorReporting('web');
}

/**
 * An uncaught request error. Only the route template, route type and method are used: never the
 * request path (tokens and slugs), headers, cookies or query string.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { reportError } = await import('@/lib/ops/error-report');
  reportError(error, { source: 'web', route: context.routePath, routeType: context.routeType, method: request.method });
};
