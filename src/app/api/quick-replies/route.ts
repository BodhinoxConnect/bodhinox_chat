import { NextResponse } from 'next/server';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { validateInteractivePayload } from '@/lib/whatsapp/interactive';
import { assertInteractiveTargets } from '@/lib/whatsapp/interactive-actions';
import { tenantOf } from '@/lib/audience/http';
import { validateWrite } from '@/lib/data/contracts';
import { withTenant } from '@/lib/db/tenant';
import {
  markMissingFiles,
  parseQuickReplyExtras,
  quickReplyData,
  quickReplyErrorResponse,
  resolveQuickReplyFiles,
} from '@/lib/inbox/quick-reply-files';
import { getT } from '@/lib/i18n/translate';
import { saveMediaReply, withReplyMedia } from '@/lib/inbox/quick-reply-media';
import { quickReplyMediaEnabled } from '@/lib/inbox/quick-reply-media-flag';
import { mediaLibraryErrorResponse } from '@/lib/inbox/media-library-http';

const t = getT('Api');

// Quick replies — reusable snippets (plain text or a saved interactive
// message) shared across the account, or private to one member (A02).
// GET lists; POST creates. Both run as the live member under RLS, which
// also hides every other member's private reply, admins included.
// POST takes two optional fields while INBOX_COMPOSER_TOOLS_ENABLED is on
// (404 when it is off): file_ids, up to 5 library file ids for a text
// reply, and private (boolean).
//
// QUICK_REPLY_MEDIA_ENABLED (S12): kind 'media' is { media_id, media_type, content_text? (caption) }, a file of the media
// library; each such row also carries media: { type, url, filename }, or null once its file was deleted there, and the
// list says media_enabled: true. Off: these rows are left out and creating one is 400.

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const mediaOn = quickReplyMediaEnabled();
    // RLS scopes to the caller's account and hides others' private replies.
    const query = ctx.db.from('quick_replies').select('*');
    const { data, error } = await (mediaOn ? query : query.neq('kind', 'media'))
      .order('created_at', { ascending: false });
    if (error)
      return NextResponse.json({ error: error.message }, { status: 500 });
    const replies = await markMissingFiles(tenantOf(ctx), data ?? []);
    if (!mediaOn) return NextResponse.json({ quick_replies: replies });
    return NextResponse.json({ quick_replies: await withReplyMedia(tenantOf(ctx), replies), media_enabled: true });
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

  let extras;
  try {
    extras = parseQuickReplyExtras(body);
  } catch (err) {
    return quickReplyErrorResponse(err);
  }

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
      return NextResponse.json({ quick_reply: await saveMediaReply(tenantOf(ctx), title, body, extras) }, { status: 201 });
    } catch (err) {
      return mediaLibraryErrorResponse(err);
    }
  }

  let content_text: string | null = null;
  let interactive_payload: unknown = null;

  if (kind === 'interactive') {
    if (extras.fileIds?.length) {
      return NextResponse.json(
        { error: 'Only a text reply can hold files.', code: 'files_text_only' },
        { status: 400 }
      );
    }
    const result = validateInteractivePayload(body.interactive_payload);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    try { await assertInteractiveTargets(ctx.db, ctx.accountId, body.interactive_payload, { refuseOwnScope: true }); }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Quick reply configuration is unavailable.' }, { status: 400 }); }
    interactive_payload = body.interactive_payload;
  } else {
    const text = typeof body.content_text === 'string' ? body.content_text : '';
    if (!text.trim() && !extras.fileIds?.length) {
      return NextResponse.json(
        { error: t('quickReplies.contentTextRequired') },
        { status: 400 }
      );
    }
    content_text = text.trim() ? text : null;
  }

  try {
    const row = { title, kind, content_text, interactive_payload };
    validateWrite('quick_replies', row, ctx);
    const data = await withTenant(tenantOf(ctx), async (tx) =>
      tx.quick_replies.create({
        data: {
          ...quickReplyData(row),
          title,
          account_id: ctx.accountId,
          user_id: ctx.userId,
          owner_user_id: extras.private ? ctx.userId : null,
          files: await resolveQuickReplyFiles(tx, ctx, extras.fileIds ?? []),
        },
      })
    );
    return NextResponse.json({ quick_reply: data }, { status: 201 });
  } catch (err) {
    return quickReplyErrorResponse(err);
  }
}
