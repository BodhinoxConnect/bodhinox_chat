// Answers shared by the inbox rule routes (A04, 238 and 206).
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { noStore } from './close-reasons-http';
import { InboxRuleError } from './inbox-rules';
import { RoutingRuleError } from './routing';

export { closeToolsOff as inboxRulesOff, noStore } from './close-reasons-http';

export function inboxRuleError(error: unknown): NextResponse {
  if (error instanceof InboxRuleError || error instanceof RoutingRuleError)
    return NextResponse.json({ error: error.code, code: error.code }, { status: error.status, headers: noStore });
  return toErrorResponse(error);
}
