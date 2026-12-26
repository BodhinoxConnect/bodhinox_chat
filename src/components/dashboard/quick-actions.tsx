"use client"

import Link from 'next/link'
import { UserPlus, Briefcase, Radio, Zap, Inbox, House } from 'lucide-react'
import type { ComponentType } from 'react'

import { useTranslations } from 'next-intl'
import { GROUP_SURFACE } from '@/components/ai/kit/page-kit'
import { cn } from '@/lib/utils'
import { useAreaAccess } from '@/hooks/use-area'
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels'
import { channelPath } from '@/lib/channels/routes'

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

// The Instagram home page, for workspaces that use Instagram.
const INSTAGRAM_HOME: Action = { labelKey: 'instagramHome', href: channelPath('instagram', 'home'), icon: House, tint: 'bg-pink-600 text-white' }

export function QuickActions({ campaignShown = false }: { campaignShown?: boolean }) {
  const t = useTranslations('Dashboard.quickActions')
  const tPage = useTranslations('Dashboard.page')
  // Broadcasts are WhatsApp-only: no shortcut once the channel state says WhatsApp is not used.
  const { data: channels } = useWorkspaceChannels()
  const whatsapp = channels ? channels.enabled.includes('whatsapp') : true
  const instagram = !!channels?.enabled.includes('instagram')
  const shortcuts = whatsapp && !campaignShown ? ACTIONS : ACTIONS.map((a) => (a.labelKey === 'newBroadcast' ? (whatsapp ? INBOX : null) : a)).filter((a): a is Action => a !== null)
  const { isOpen } = useAreaAccess()
  const actions = (instagram ? [...shortcuts, INSTAGRAM_HOME] : shortcuts).filter((a) => isOpen(a.href))
  if (!actions.length) return null

  return (
    <div className="@container" data-support-area="home.quick-actions">
      <div className={cn('grid grid-cols-2 gap-3', actions.length === 4 ? '@min-[54rem]:grid-cols-4' : actions.length === 5 ? '@2xl:grid-cols-3 @min-[54rem]:grid-cols-5' : '@2xl:grid-cols-3')}>
        {actions.map((a) => {
          const Icon = a.icon
          return (
            <Link
              key={a.href}
              href={a.href}
              data-slot="grouped-list-group"
              className={cn(GROUP_SURFACE, 'flex min-h-14 flex-col items-start gap-2.5 px-3.5 py-3 outline-none @md:flex-row @md:items-center @md:gap-3 transition duration-150 hover:bg-muted/40 active:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 last:odd:col-span-2 @2xl:last:odd:col-span-1')}
            >
              <div className={`flex size-9 shrink-0 items-center justify-center rounded-[10px] ${a.tint}`}>
                <Icon className="size-[18px]" />
              </div>
              <span className="line-clamp-2 wrap-break-word min-w-0 max-w-full @md:flex-1 text-[15px] leading-tight font-semibold text-foreground">{a === INBOX ? tPage('openInbox') : t(a.labelKey as string)}</span>
            </Link>
          )
        })}
      </div>
    </div>
  )
}
