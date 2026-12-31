// POST /api/flows/import (agents and above, 10 an hour): the body is the file itself, as JSON (A06, 127; src/lib/flows/flow-file.ts).
//   201 { flows: [{ id, name, channel, missing: [{ trigger, step, step_type, field, kind, name, reason }] }] }, in the file's order: all new drafts.
//   What a flow would run without is also marked in its config (`to_fill`, src/lib/flows/to-fill.ts) and keeps it from going live.
//   Every refusal means that nothing was made. 400 invalid_file { flow_number? | field? } | wrong_format | unsupported_version { supported } |
//   too_many_flows { max } | too_many_steps { flow, max } | unknown_step or step_not_enabled { flow, step_type } | unknown_trigger or
//   trigger_not_enabled { flow, trigger } | setting_not_enabled { flow, step, setting }; 403 secret_needs_admin or
//   discount_code_needs_admin { flow }; 404 not_available while
//   FLOW_FILES_ENABLED is off; 409 already_loaded { retry_after_seconds } (the same file within 60 seconds) | channel_not_available { channel };
//   413 file_too_large { max_bytes }.
// Audited with ids and number. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { readJsonBody } from '@/lib/data/body';
import { flowFilesEnabled } from '@/lib/flows/extra-steps-flag';
import { FLOW_FILE_LIMITS, importFlows } from '@/lib/flows/flow-file';
import { flowFileError, flowFilesOff } from '@/lib/flows/flow-file-http';
import { noStore } from '@/lib/flows/settings-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    if (!flowFilesEnabled()) return flowFilesOff();
    const limit = await checkRateLimit(`flows:import:${ctx.userId}`, RATE_LIMITS.flowFile);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json({ flows: await importFlows(ctx, await readJsonBody(request, FLOW_FILE_LIMITS.bytes)) }, { status: 201, headers: noStore });
  } catch (error) {
    return flowFileError(error, 'invalid_file');
  }
}
