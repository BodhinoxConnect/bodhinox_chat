'use client'
// Pause or resume automated replies in a conversation (Stage 5: timed pauses).
// Paused: who paused, until when, and Resume. Not paused: a small "Pause
// automations" menu with the pause lengths, for this conversation or all of
// the contact's conversations. Writes go through POST /api/inbox/pause.
// It sits in the contact panel's Automation section (the thread's More menu and banner pause and resume too).
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useFormatter } from '@/lib/format/use-formatter'
import { toast } from 'sonner'
import { Bot, PauseCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/data/client'
import { authFetch } from '@/lib/auth/client'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useAuth } from '@/hooks/use-auth'
import { PAUSE_MINUTES_CHOICES } from '@/lib/flows/types'
import { pauseActive } from '@/lib/inbox/pause-state'

interface PauseState {
  paused: boolean
  until: string | null
  by: string | null
}

async function loadPause(conversationId: string): Promise<PauseState | null> {
  const { data, error } = await createClient().from('conversations')
    .select('bot_paused,bot_paused_until,bot_paused_by').eq('id', conversationId).maybeSingle()
  if (error || !data) return null
  const row = data as { bot_paused?: boolean; bot_paused_until?: string | null; bot_paused_by?: string | null }
  const paused = pauseActive(row)
  return { paused, until: paused ? row.bot_paused_until ?? null : null, by: paused ? row.bot_paused_by ?? null : null }
}

async function loadMemberName(userId: string): Promise<string | null> {
  try {
    const res = await authFetch('/api/account/members', { cache: 'no-store' })
    if (!res.ok) return null
    const json = (await res.json()) as { members?: { user_id: string; full_name: string | null }[] }
    return json.members?.find((m) => m.user_id === userId)?.full_name?.trim() || null
  } catch {
    return null
  }
}

export function BotPauseControl({ conversationId, paused: initial }: { conversationId: string; paused: boolean }) {
  const t = useTranslations('Inbox.pause')
  const format = useFormatter()
  const { canSendMessages } = useAuth()
  const [state, setState] = useState<PauseState>({ paused: initial, until: null, by: null })
  const [byName, setByName] = useState<string | null>(null)
  const [wholeContact, setWholeContact] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    loadPause(conversationId).then((loaded) => { if (!cancelled && loaded) setState(loaded) }).catch(() => {})
    return () => { cancelled = true }
  }, [conversationId])

  useEffect(() => {
    let cancelled = false
    if (state.by) loadMemberName(state.by).then((name) => { if (!cancelled) setByName(name) })
    else setByName(null)
    return () => { cancelled = true }
  }, [state.by])

  // A timed pause ends by itself: hide it once its time has passed.
  useEffect(() => {
    if (!state.paused || !state.until) return
    const ms = new Date(state.until).getTime() - Date.now()
    if (!(ms > 0)) { setState({ paused: false, until: null, by: null }); return }
    const timer = setTimeout(() => setState({ paused: false, until: null, by: null }), Math.min(ms, 2_147_000_000))
    return () => clearTimeout(timer)
  }, [state.paused, state.until])

  const submit = async (body: Record<string, unknown>) => {
    setBusy(true)
    try {
      const res = await authFetch('/api/inbox/pause', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversation_id: conversationId, ...body }),
      })
      if (!res.ok) throw new Error('pause failed')
      const json = (await res.json()) as { paused: boolean; until: string | null; paused_by: string | null }
      setState({ paused: json.paused, until: json.until, by: json.paused_by })
    } catch {
      toast.error(t('failed'))
    } finally {
      setBusy(false)
    }
  }

  const tPanel = useTranslations('Inbox.contactPanel')
  const who = state.by ? (byName ? t('pausedBy', { name: byName }) : t('paused')) : t('paused')
  const when = state.until
    ? t('until', { time: format.dateTime(new Date(state.until), { dateStyle: 'medium', timeStyle: 'short' }) })
    : t('untilResumed')
  const sameDay = state.until ? new Date(state.until).toDateString() === new Date().toDateString() : false
  const shortWhen = `${t('pausedShort')} · ${state.until
    ? t('until', { time: format.dateTime(new Date(state.until), sameDay ? { timeStyle: 'short' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) })
    : t('untilResumed')}`
  // The pause menu: a heading, the timed lengths as a two-column grid of tiles,
  // "Until I resume" across the bottom, then the whole-contact switch.
  const pauseItems = (
    <>
      <p className="text-muted-foreground flex items-center gap-1.5 px-1.5 pt-0.5 pb-2 text-[11px] font-semibold tracking-wide uppercase">
        <PauseCircle className="size-3.5" aria-hidden />
        {t('pause')}
      </p>
      <DropdownMenuGroup className="grid grid-cols-2 gap-1">
        {PAUSE_MINUTES_CHOICES.map((minutes) => (
          <DropdownMenuItem
            key={String(minutes)}
            onClick={() => submit({ action: 'pause', minutes, scope: wholeContact ? 'contact' : 'conversation' })}
            className={cn(
              'bg-muted/60 hover:bg-muted min-h-8 justify-center rounded-lg px-2 text-[13px] font-medium tabular-nums',
              minutes === null && 'col-span-2'
            )}
          >
            {t(`choices.${minutes === null ? 'forever' : String(minutes)}`)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuGroup>
      <DropdownMenuSeparator className="my-1.5" />
      <DropdownMenuCheckboxItem checked={wholeContact} onCheckedChange={(checked) => setWholeContact(checked === true)} className="text-[12.5px]">
        {t('allConversations')}
      </DropdownMenuCheckboxItem>
    </>
  )

  // One settings row, like Consent above it: a small tile, "Automation" with a short state
  // line, and an on/off switch. Switching off opens the pause lengths; switching on resumes.
  // Who paused it, and the full end time, show on hover.
  const detail = state.paused ? `${who} · ${when}` : t('running')
  const track = (on: boolean) => (
    <span
      aria-hidden
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors duration-200',
        on ? 'bg-primary' : 'bg-amber-500/80'
      )}
    >
      <span className={cn('bg-card block size-4 rounded-full shadow-sm transition-transform duration-200', on && 'translate-x-4 rtl:-translate-x-4')} />
    </span>
  )
  const switchClass = 'inline-flex shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 disabled:opacity-50'
  return (
    <div className="flex min-h-9 min-w-0 items-center gap-2" data-bot-paused={state.paused ? 'true' : 'false'}>
      <span
        aria-hidden
        className={cn(
          'flex size-6 shrink-0 items-center justify-center rounded-md',
          state.paused ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400' : 'bg-primary/10 text-primary'
        )}
      >
        {state.paused ? <PauseCircle className="size-3.5" /> : <Bot className="size-3.5" />}
      </span>
      <div className="min-w-0 flex-1" title={detail}>
        <h3 className="text-[13px] leading-[18px] font-semibold" title={tPanel('automationHint')}>{tPanel('automation')}</h3>
        <p className={cn('truncate text-[11px] leading-4', state.paused ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground')}>
          {state.paused ? shortWhen : t('running')}
        </p>
        <span role="status" className="sr-only">{detail}</span>
      </div>
      {!canSendMessages ? (
        track(!state.paused)
      ) : state.paused ? (
        <button
          type="button"
          role="switch"
          aria-checked={false}
          aria-label={`${tPanel('automation')}: ${t('resume')}`}
          title={t('resume')}
          disabled={busy}
          onClick={() => submit({ action: 'resume', scope: wholeContact ? 'contact' : 'conversation' })}
          className={switchClass}
        >
          {track(false)}
        </button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger disabled={busy} aria-label={t('pause')} title={t('pause')} className={switchClass}>
            {track(true)}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64 p-1.5">
            {pauseItems}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
