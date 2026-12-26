// GET /api/whatsapp/templates/features — which template extras the screens show (v3.1-d, backlog 75): { organise, one_tap, products }.
// Any signed-in member. The screens ask the server, so no switch needs a build variable.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { requireSession } from '@/lib/auth/session';
import { productTemplatesEnabled } from '@/lib/whatsapp/product-templates';
import { templateOneTapEnabled, templateOrganiseEnabled } from '@/lib/whatsapp/template-organise-flag';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    await requireSession(request);
    return NextResponse.json({ organise: templateOrganiseEnabled(), one_tap: templateOneTapEnabled(), products: productTemplatesEnabled() },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
