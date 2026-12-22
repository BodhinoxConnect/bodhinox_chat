/** The team limit for a campaign body (v3.1-d): template-team-gate.ts as an answer the two campaign routes return. */
import { NextResponse } from 'next/server';
import { getT } from '@/lib/i18n/translate';
import type { TenantContext } from '@/lib/db/tenant';
import { TEMPLATE_REFUSALS, templateSendRefusalFor } from './template-team-gate';

const t = getT('Api.templates.organise');

/** The refusal for `templateId` or `abTest.templateId` of an unparsed campaign body, or null to go on. */
export async function campaignTemplateRefusal(ctx: TenantContext, body: unknown): Promise<NextResponse | null> {
  const input = (body ?? {}) as { templateId?: unknown; abTest?: { templateId?: unknown } | null };
  for (const id of [input.templateId, input.abTest?.templateId]) {
    if (typeof id !== 'string') continue;
    const refusal = await templateSendRefusalFor(ctx, { id });
    if (refusal) {
      const { code, status } = TEMPLATE_REFUSALS[refusal];
      return NextResponse.json({ error: t(refusal), code }, { status, headers: { 'Cache-Control': 'no-store' } });
    }
  }
  return null;
}
