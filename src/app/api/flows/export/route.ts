// POST /api/flows/export (admins and owners, 10 an hour) { flow_ids: [1 to 50 ids] } — the drafts of these flows as one file (A06, 127;
//   format in src/lib/flows/flow-file.ts). 200: the file itself, as a download.
//   400 invalid_request | too_many_flows { max } | too_many_steps { flow, max }; 404 flow_not_found (also another workspace's: then nothing is
//   saved), or not_available while FLOW_FILES_ENABLED is off; 409 cannot_be_saved { flow }: an id could not be taken out of that flow;
//   413 file_too_large { max_bytes }: the file could not be loaded again.
// Audited with ids and number. CSRF/mutation origin is enforced by src/proxy.ts.
import { requireRole } from '@/lib/auth/account';
import { readJsonBody } from '@/lib/data/body';
import { flowFilesEnabled } from '@/lib/flows/extra-steps-flag';
import { exportFlows } from '@/lib/flows/flow-file';
import { flowFileError, flowFilesOff } from '@/lib/flows/flow-file-http';
import { noStore } from '@/lib/flows/settings-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

/** Far more than 50 ids. */
const MAX_BYTES = 8 * 1024;

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!flowFilesEnabled()) return flowFilesOff();
    const limit = await checkRateLimit(`flows:export:${ctx.userId}`, RATE_LIMITS.flowFile);
    if (!limit.success) return rateLimitResponse(limit);
    const file = await exportFlows(ctx, await readJsonBody(request, MAX_BYTES));
    return new Response(file, { headers: { ...noStore, 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="flows.json"', 'X-Content-Type-Options': 'nosniff' } });
  } catch (error) {
    return flowFileError(error, 'invalid_request', MAX_BYTES);
  }
}
