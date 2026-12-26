// GET /api/whatsapp/templates/features — which template extras the screens show (v3.1-d): { organise, one_tap }.
// Any signed-in member. The screens ask the server, so neither switch needs a build variable.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { requireSession } from '@/lib/auth/session';
import { templateOneTapEnabled, templateOrganiseEnabled } from '@/lib/whatsapp/template-organise-flag';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    await requireSession(request);
    return NextResponse.json({ organise: templateOrganiseEnabled(), one_tap: templateOneTapEnabled() },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
