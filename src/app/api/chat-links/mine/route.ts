// GET /api/chat-links/mine (v1.3-k, agents and up): the caller's own links, for Profile. Never anyone else's: the member
// comes from the session, and nothing in the request is read.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { linkError, linkNotFound, noStore } from '@/lib/chat-links/http';
import { trackedUrl } from '@/lib/chat-links/ref';
import { myLinks } from '@/lib/chat-links/store';
import { linkOriginTx } from '@/lib/commerce/link-domain';
import { withTenant } from '@/lib/db/tenant';

export async function GET() {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('agent');
    const { links, own } = await withTenant(tenantOf(ctx), async (tx) => ({ links: await myLinks(tx, ctx.accountId, ctx.userId), own: await linkOriginTx(tx, ctx.accountId) }));
    return NextResponse.json({ links: links.map(({ id, name, code }) => ({ id, name, url: trackedUrl(code, own) })) }, { headers: noStore });
  } catch (err) {
    return linkError(err);
  }
}
