// GET /api/chat-links/export (v1.3-j, admins only): the tracked links as CSV, one row per link with its totals.
import { NextResponse } from 'next/server';

import { csvCell } from '@/lib/audience/csv-cell';
import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { chatSourceTrackingEnabled, CLICKS_COUNTED_MAX, qrWebLinksEnabled } from '@/lib/chat-links/config';
import { linkError, linkNotFound, noStore } from '@/lib/chat-links/http';
import { trackedUrl } from '@/lib/chat-links/ref';
import { listLinks } from '@/lib/chat-links/store';
import { linkOriginTx } from '@/lib/commerce/link-domain';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';

export async function GET() {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('admin');
    const { links, own } = await withTenant(tenantOf(ctx), async (tx) => ({ links: await listLinks(tx, ctx.accountId), own: await linkOriginTx(tx, ctx.accountId) }));
    const t = getT('ChatLinks.csv');
    const web = qrWebLinksEnabled();
    const rows = [
      [t('name'), t('code'), t('link'), t('number'), t('created'), t('clicks'), t('chats'), t('contacts'), t('archived'), t('assignedTo'), t('assignment'), ...(web ? [t('webAddress')] : [])],
      ...links.map((l) => [l.name, l.code, trackedUrl(l.code, own), l.number ? `+${l.number}` : '', l.created_at,
        l.clicks_90d > CLICKS_COUNTED_MAX ? `${CLICKS_COUNTED_MAX}+` : l.clicks_90d, l.chats, l.contacts, l.archived_at ?? '',
        l.assign_to ? l.assignee_label ?? t('assigneeGone') : '', l.assign_to ? t(`mode.${l.assign_mode}`) : '', ...(web ? [l.web_url ?? ''] : [])]),
    ];
    // The byte order mark makes spreadsheet apps read names in any script as UTF-8.
    return new NextResponse(`﻿${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`, {
      headers: { ...noStore, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="chat-links.csv"' },
    });
  } catch (err) {
    return linkError(err);
  }
}
