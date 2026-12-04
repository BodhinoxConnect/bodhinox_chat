'use client'
// Pause or resume automated replies in a conversation (Stage 5: timed pauses).
// Paused: who paused, until when, and Resume. Not paused: a small "Pause
// automations" menu with the pause lengths, for this conversation or all of
// the contact's conversations. Writes go through POST /api/inbox/pause.
// It sits in the contact panel's Automation section (the thread's More menu and banner pause and resume too).
import { useEffect, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { toast } from 'sonner'
import { Bot, ChevronDown, PauseCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { createClient } from '@/lib/data/client'
import { authFetch } from '@/lib/auth/client'
import { Button } from '@/components/ui/button'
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
  // One status row, like Consent above it: icon tile, title and state, and the action on the right.
  return (
    <div className="flex min-w-0 items-center gap-3" data-bot-paused={state.paused ? 'true' : 'false'}>
      <span
        aria-hidden
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-lg',
          state.paused ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400' : 'bg-primary/10 text-primary'
        )}
      >
        {state.paused ? <PauseCircle className="size-4" /> : <Bot className="size-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <h3 className="text-[13px] leading-5 font-semibold" title={tPanel('automationHint')}>{tPanel('automation')}</h3>
        <p
          role="status"
          title={state.paused ? `${who} · ${when}` : undefined}
          className={cn('line-clamp-2 text-[12px] leading-4', state.paused ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground')}
        >
          {state.paused ? `${who} · ${when}` : t('running')}
        </p>
      </div>
      {state.paused ? (
        <Button variant="outline" size="sm" className="h-7 shrink-0 rounded-lg px-2.5 text-[12px]" disabled={busy || !canSendMessages}
          onClick={() => submit({ action: 'resume', scope: wholeContact ? 'contact' : 'conversation' })}>
          {t('resume')}
        </Button>
      ) : canSendMessages ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            disabled={busy}
            aria-label={t('pause')}
            className="hover:bg-muted border-border inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2.5 text-[12px] font-medium transition-colors duration-150 disabled:opacity-50"
          >
            {t('pauseShort')}
            <ChevronDown className="text-muted-foreground size-3.5" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuGroup>
              {PAUSE_MINUTES_CHOICES.map((minutes) => (
                <DropdownMenuItem key={String(minutes)} onClick={() => submit({ action: 'pause', minutes, scope: wholeContact ? 'contact' : 'conversation' })}>
                  {t(`choices.${minutes === null ? 'forever' : String(minutes)}`)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem checked={wholeContact} onCheckedChange={(checked) => setWholeContact(checked === true)}>
              {t('allConversations')}
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  )
}
