// GET /api/instagram/status — any member. Always 200:
//   { enabled: false, reason, accounts: [] }  while Instagram is off or not configured
//   { enabled: true, appId, humanAgentEnabled, accounts }  otherwise; publishingEnabled: true where this workspace may post (v3.3-d)
// accounts are the workspace's Instagram accounts without any token column
// (the app role holds column grants only), each with `accessible`: whether the
// caller may use it, for the filter of the Instagram reports. Never calls Instagram.

import { NextResponse } from 'next/server';
import { usableInstagramAccounts } from '@/lib/analytics/usable-channels';
import { requireSession } from '@/lib/auth/session';
import { igPublishingEnabled, instagramStatus } from '@/lib/instagram/config';
import { listInstagramAccounts } from '@/lib/instagram/connection';
import { actorOf, NO_STORE, routeError } from '../_lib/route';

export const runtime = 'nodejs';

/** Backlog 267: a member is warned only about the Instagram accounts they may use. */
const NO_WARNINGS = { sendsPausedUntil: undefined, sendsPausedReason: undefined, publicReplyRefusedAt: undefined };

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    const status = instagramStatus();
    const accounts = status.enabled ? await listInstagramAccounts(actorOf(session)) : [];
    const usable = accounts.length ? await usableInstagramAccounts(actorOf(session)) : new Set<string>();
    return NextResponse.json({ ...status, ...(status.enabled && igPublishingEnabled(session.accountId) ? { publishingEnabled: true } : {}), accounts: accounts.map((a) => ({ ...a, ...(usable.has(a.id) ? {} : NO_WARNINGS), accessible: usable.has(a.id) })) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
