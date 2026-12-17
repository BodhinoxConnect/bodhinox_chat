"use client"

import Link from 'next/link'
import { UserPlus, Briefcase, Radio, Zap, Inbox } from 'lucide-react'
import type { ComponentType } from 'react'

import { useTranslations } from 'next-intl'
import { cn } from '@/lib/utils'
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels'

// Quick-action shortcuts. Each navigates to the page that owns the
// relevant "create" flow. We deliberately don't try to auto-open any
// modal on the target page — that'd require touching those pages,
// which is out of scope here.
interface Action {
  labelKey: string
  href: string
  icon: ComponentType<{ className?: string }>
  tint: string
}

const ACTIONS: Action[] = [
  { labelKey: 'newContact', href: '/contacts', icon: UserPlus, tint: 'bg-sky-600 text-white' },
  { labelKey: 'newDeal', href: '/pipelines', icon: Briefcase, tint: 'bg-indigo-600 text-white' },
  { labelKey: 'newBroadcast', href: '/broadcasts/new', icon: Radio, tint: 'bg-emerald-600 text-white' },
  { labelKey: 'newAutomation', href: '/automations/new', icon: Zap, tint: 'bg-violet-600 text-white' },
]

/** Where Home already shows the campaign banner, its shortcut gives way to the inbox. */
const INBOX: Action = { labelKey: 'openInbox', href: '/inbox', icon: Inbox, tint: 'bg-teal-600 text-white' }

export function QuickActions({ campaignShown = false }: { campaignShown?: boolean }) {
  const t = useTranslations('Dashboard.quickActions')
  const tPage = useTranslations('Dashboard.page')
  // Broadcasts are WhatsApp-only: no shortcut once the channel state says WhatsApp is not used.
  const { data: channels } = useWorkspaceChannels()
  const whatsapp = channels ? channels.enabled.includes('whatsapp') : true
  const actions = whatsapp && !campaignShown ? ACTIONS : ACTIONS.map((a) => (a.labelKey === 'newBroadcast' ? (whatsapp ? INBOX : null) : a)).filter((a): a is Action => a !== null)

  return (
    <div className="@container" data-support-area="home.quick-actions">
      <div className={cn('grid grid-cols-2 gap-2.5', actions.length === 4 ? '@2xl:grid-cols-4' : '@2xl:grid-cols-3')}>
        {actions.map((a) => {
          const Icon = a.icon
          return (
            <Link
              key={a.href}
              href={a.href}
              className="group flex min-w-0 items-center gap-3 rounded-xl border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring/50 bg-card px-3 py-2.5 transition-colors duration-150 hover:bg-muted/60 last:odd:col-span-2 @2xl:last:odd:col-span-1"
            >
              <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] ${a.tint}`}>
                <Icon className="h-4 w-4" />
              </div>
              <span className="min-w-0 flex-1 line-clamp-2 text-[13px] leading-tight font-medium text-foreground">{a === INBOX ? tPage('openInbox') : t(a.labelKey as string)}</span>
            </Link>
          )
        })}
      </div>
    </div>
  )
}
