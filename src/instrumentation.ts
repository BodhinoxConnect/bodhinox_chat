import type { Instrumentation } from 'next';

/**
 * Next.js instrumentation (v1.1-b): error reporting for the web process. Off unless
 * ERROR_TRACKING_ENABLED=true with an https ERROR_TRACKING_DSN (src/lib/ops/error-report.ts). Off,
 * both hooks return before importing anything and nothing is sent. Node runtime only. A reporter
 * that fails to load never stops the server: one log line, then reporting stays off.
 */
const trackingOn = () => process.env.NEXT_RUNTIME === 'nodejs' && process.env.ERROR_TRACKING_ENABLED === 'true';

export async function register(): Promise<void> {
  if (!trackingOn()) return;
  try {
    const { initErrorReporting } = await import('@/lib/ops/error-report');
    await initErrorReporting('web');
  } catch {
    console.error('[ops] error tracking unavailable');
  }
}

/**
 * An uncaught request error. Only the route template, route type and method are used: never the
 * request path (tokens and slugs), headers, cookies or query string.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (!trackingOn()) return;
  try {
    const { reportError } = await import('@/lib/ops/error-report');
    reportError(error, { source: 'web', route: context.routePath, routeType: context.routeType, method: request.method });
  } catch { /* reporting never breaks the request */ }
};
