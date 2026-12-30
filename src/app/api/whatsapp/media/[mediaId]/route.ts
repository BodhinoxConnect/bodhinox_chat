import { NextResponse } from 'next/server'
import { createClient } from '@/lib/data/server'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import { orderNumbers } from '@/lib/whatsapp/sender-config'
import { getT } from '@/lib/i18n/translate'
import { parseByteRange, singleRange } from '@/lib/media/byte-range'
import { mediaProxyHeaders } from '@/lib/media/proxy-response-headers'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { AuthError } from '@/lib/auth/errors'
import { tenantOf } from '@/lib/audience/http'
import { channelAccessFor } from '@/lib/inbox/channel-access'
import { visibilityRestricted } from '@/lib/inbox/inbox-scope'
import { loadInboxSettings } from '@/lib/inbox/inbox-settings'

const t = getT('Api')

export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const { mediaId } = await params

    if (!mediaId) {
      return NextResponse.json(
        { error: t('media.idRequired') },
        { status: 400 }
      )
    }

    const db = await createClient()

    const {
      data: { user },
      error: authError,
    } = await db.auth.getUser()

    if (authError || !user) {
      return NextResponse.json(
        { error: t('common.unauthorized') },
        { status: 401 }
      )
    }

    // Resolve the caller's account_id — whatsapp_config is one-per-
    // account post-multi-user, so a teammate fetching media for a
    // conversation in the shared inbox needs the account's config,
    // not their personal (non-existent) row.
    const { data: profile } = await db
      .from('profiles')
      .select('account_id')
      .eq('user_id', user.id)
      .maybeSingle()
    const accountId = profile?.account_id as string | undefined
    if (!accountId) {
      return NextResponse.json(
        { error: t('common.profileNotLinked') },
        { status: 403 },
      )
    }

    // Per-channel team access: a member limited to some channels reads only media
    // of a message they can see (the messages read applies their channel list and
    // the chat setting). So does everyone who sees only their own chats (v3.2-b).
    const member = await getCurrentAccount()
    const tenant = tenantOf(member)
    if ((await channelAccessFor(tenant)).restricted
      || (visibilityRestricted(member.role) && (await loadInboxSettings(tenant)).agent_visibility === 'assigned')) {
      const { data: seen } = await db
        .from('messages')
        .select('id')
        .eq('media_url', `/api/whatsapp/media/${mediaId}`)
        .limit(1)
      if (!(Array.isArray(seen) ? seen.length : seen)) {
        return NextResponse.json({ error: t('media.fetchFailed') }, { status: 404 })
      }
    }

    // The workspace's numbers, default first. Meta hands a media id only to
    // the WABA it arrived on, so a workspace with numbers in several WABAs
    // (each with its own token) tries each distinct token in turn.
    const { data: rows, error: configError } = await db
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
    const configs = orderNumbers(
      ((Array.isArray(rows) ? rows : rows ? [rows] : []) as { id?: string; is_default?: boolean | null; created_at?: string | null; access_token?: string | null }[])
        .filter((row) => !!row.access_token)
    )

    if (configError || configs.length === 0) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfigured') },
        { status: 400 }
      )
    }

    const tokens = [...new Set(configs.map((row) => decrypt(row.access_token!)))]
    let accessToken = ''
    let mediaInfo: Awaited<ReturnType<typeof getMediaUrl>> | null = null
    let lastError: unknown = null
    for (const token of tokens) {
      try {
        mediaInfo = await getMediaUrl({ mediaId, accessToken: token })
        accessToken = token
        break
      } catch (error) {
        lastError = error
      }
    }
    if (!mediaInfo) throw lastError

    // Download the binary data. A player seeks with one range at a time: Meta is asked for that part only, and when it
    // sends the whole file instead the part is cut here. Nothing is kept: each request passes the checks above.
    const range = singleRange(request.headers.get('range'))
    const { buffer, contentType, contentRange } = await downloadMedia({
      downloadUrl: mediaInfo.url,
      accessToken,
      range,
    })
    const headers = {
      'Content-Type': contentType || mediaInfo.mimeType || 'application/octet-stream',
      ...mediaProxyHeaders(mediaId, contentType || mediaInfo.mimeType),
    }
    if (!range) return new Response(new Uint8Array(buffer), { status: 200, headers })

    const cut = contentRange ? null : parseByteRange(range, buffer.length)
    if (cut === 'unsatisfiable') {
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${buffer.length}` } })
    }
    const part = cut ? buffer.subarray(cut.start, cut.end + 1) : buffer
    return new Response(new Uint8Array(part), {
      status: 206,
      headers: {
        ...headers,
        'Accept-Ranges': 'bytes',
        'Content-Range': contentRange ?? `bytes ${cut!.start}-${cut!.end}/${buffer.length}`,
        'Content-Length': String(part.length),
      },
    })
  } catch (error) {
    if (error instanceof AuthError) return toErrorResponse(error)
    console.error('Error in WhatsApp media GET:', error)
    return NextResponse.json(
      { error: t('media.fetchFailed') },
      { status: 500 }
    )
  }
}
