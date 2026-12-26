// GET /api/whatsapp/templates/features — which template extras the screens show (v3.1-d, backlog 75 and 70 a):
// { organise, one_tap, products, help, unpause }.
// Any signed-in member. The screens ask the server, so no switch needs a build variable.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { requireSession } from '@/lib/auth/session';
import { productTemplatesEnabled } from '@/lib/whatsapp/product-templates';
import { templateHelpEnabled, templateUnpauseEnabled } from '@/lib/whatsapp/template-help-flag';
import { templateOneTapEnabled, templateOrganiseEnabled } from '@/lib/whatsapp/template-organise-flag';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    await requireSession(request);
    return NextResponse.json({
      organise: templateOrganiseEnabled(), one_tap: templateOneTapEnabled(), products: productTemplatesEnabled(),
      help: templateHelpEnabled(), unpause: templateUnpauseEnabled(),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
