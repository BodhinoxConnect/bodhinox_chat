// GET /api/account/automation-tools: what Settings > Integrations > Automation tools shows (v1.2-f): the tools with the
// owner's public links, the API address and the scopes a key needs. Read-only, for any signed-in member; nothing here
// belongs to one workspace. 404 while AUTOMATION_TOOLS_ENABLED is off.
import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { appOrigin } from '@/lib/auth/csrf';
import {
  AUTOMATION_TOOL_IDS, automationToolsEnabled, parseAutomationToolLinks, RECOMMENDED_SCOPES, type AutomationToolsData,
} from '@/lib/integrations/automation-tools/config';

export async function GET() {
  if (!automationToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  try {
    await getCurrentAccount();
    const links = parseAutomationToolLinks(process.env.AUTOMATION_TOOL_LINKS);
    const body: AutomationToolsData = {
      tools: AUTOMATION_TOOL_IDS.map((id) => ({ id, url: links[id] ?? null })),
      apiBaseUrl: `${appOrigin()}/api/v1`,
      scopes: RECOMMENDED_SCOPES,
    };
    return NextResponse.json(body, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
