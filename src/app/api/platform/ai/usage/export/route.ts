// POST /api/platform/ai/usage/export (permission 'ai_usage': super_admin and billing; MFA-recent, CSRF-checked, and
//   5 exports per admin per 10 minutes) - body { from, to, group: kind | key_source | workspace | model | day }.
//   200 text/csv: ids, names and numbers only (workspace id and name, plan, provider and model names, days, calls,
//   tokens, cost in USD, AI credits); never message content, prompts or keys. Every cell is formula-safe. Each export
//   is recorded in the platform audit trail ('ai_usage.exported') before the file is returned. 400 invalid; 429.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { exportAiUsage, parseAiUsageExport } from '@/lib/platform/ai-usage';

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'ai_usage', mutation: true });
    const input = parseAiUsageExport(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    const file = await exportAiUsage(admin, input, request);
    return new NextResponse(file.csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="bodhinox-ai-${input.group.replace('_', '-')}-${input.range.from}-${input.range.to}.csv"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Export-Truncated': '0',
      },
    });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
