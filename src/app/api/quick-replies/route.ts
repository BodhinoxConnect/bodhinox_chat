import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { validateInteractivePayload } from '@/lib/whatsapp/interactive';
import { assertInteractiveTargets } from '@/lib/whatsapp/interactive-actions';
import { getT } from '@/lib/i18n/translate';
import { tenantOf } from '@/lib/audience/http';
import { saveMediaReply, withReplyMedia } from '@/lib/inbox/quick-reply-media';
import { quickReplyMediaEnabled } from '@/lib/inbox/quick-reply-media-flag';
import { mediaLibraryErrorResponse } from '@/lib/inbox/media-library-http';

const t = getT('Api');

// Quick replies — reusable snippets (plain text or a saved interactive
// message) shared across the account. GET lists; POST creates. Mirrors
// the automations route: RLS-scoped read via the user client, service-
// role write after an explicit role check.
//
// QUICK_REPLY_MEDIA_ENABLED (S12): kind 'media' is { media_id, media_type, content_text? (caption) }, a file of the media
// library; each such row also carries media: { type, url, filename }, or null once its file was deleted there, and the
// list says media_enabled: true. Off: these rows are left out and creating one is 400.

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const mediaOn = quickReplyMediaEnabled();
    // RLS (quick_replies_select) scopes to the caller's account.
    const query = ctx.db.from('quick_replies').select('*');
    const { data, error } = await (mediaOn ? query : query.neq('kind', 'media'))
      .order('created_at', { ascending: false });
    if (error)
      return NextResponse.json({ error: error.message }, { status: 500 });
    if (!mediaOn) return NextResponse.json({ quick_replies: data ?? [] });
    return NextResponse.json({ quick_replies: await withReplyMedia(tenantOf(ctx), data ?? []), media_enabled: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }

  const body = await request.json().catch(() => null);
  if (!body)
    return NextResponse.json(
      { error: t('common.invalidJson') },
      { status: 400 }
    );

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const kind = body.kind === 'interactive' ? 'interactive' : 'text';
  if (!title) {
    return NextResponse.json(
      { error: t('quickReplies.titleRequired') },
      { status: 400 }
    );
  }

  if (body.kind === 'media') {
    if (!quickReplyMediaEnabled())
      return NextResponse.json({ error: t('quickReplies.kindInvalid') }, { status: 400 });
    try {
      return NextResponse.json({ quick_reply: await saveMediaReply(tenantOf(ctx), title, body) }, { status: 201 });
    } catch (err) {
      return mediaLibraryErrorResponse(err);
    }
  }

  let content_text: string | null = null;
  let interactive_payload: unknown = null;

  if (kind === 'interactive') {
    const result = validateInteractivePayload(body.interactive_payload);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    try { await assertInteractiveTargets(ctx.db, ctx.accountId, body.interactive_payload, { refuseWebchat: true }); }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Quick reply configuration is unavailable.' }, { status: 400 }); }
    interactive_payload = body.interactive_payload;
  } else {
    const text = typeof body.content_text === 'string' ? body.content_text : '';
    if (!text.trim()) {
      return NextResponse.json(
        { error: t('quickReplies.contentTextRequired') },
        { status: 400 }
      );
    }
    content_text = text;
  }

  const { data, error } = await ctx.db
    .from('quick_replies')
    .insert({
      account_id: ctx.accountId,
      user_id: ctx.userId,
      title,
      kind,
      content_text,
      interactive_payload,
    })
    .select()
    .single();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ quick_reply: data }, { status: 201 });
}
