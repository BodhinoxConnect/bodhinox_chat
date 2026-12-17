"use client"

import Link from 'next/link'
import { UserPlus, Briefcase, Radio, Zap } from 'lucide-react'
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
  { labelKey: 'newContact', href: '/contacts', icon: UserPlus, tint: 'bg-sky-500/12 text-sky-700 dark:text-sky-300' },
  { labelKey: 'newDeal', href: '/pipelines', icon: Briefcase, tint: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  { labelKey: 'newBroadcast', href: '/broadcasts/new', icon: Radio, tint: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
  { labelKey: 'newAutomation', href: '/automations/new', icon: Zap, tint: 'bg-violet-500/12 text-violet-700 dark:text-violet-300' },
]

export function QuickActions() {
  const t = useTranslations('Dashboard.quickActions')
  // Broadcasts are WhatsApp-only: no shortcut once the channel state says WhatsApp is not used.
  const { data: channels } = useWorkspaceChannels()
  const whatsapp = channels ? channels.enabled.includes('whatsapp') : true
  const actions = whatsapp ? ACTIONS : ACTIONS.filter((a) => a.labelKey !== 'newBroadcast')

  return (
    <div className="@container" data-support-area="home.quick-actions">
      <div className={cn('grid gap-2.5 @xs:grid-cols-2', actions.length === 4 ? '@2xl:grid-cols-4' : '@2xl:grid-cols-3')}>
        {actions.map((a) => {
          const Icon = a.icon
          return (
            <Link
              key={a.href}
              href={a.href}
              className="group flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 transition-colors duration-150 hover:bg-muted/60 @xs:last:odd:col-span-2 @2xl:last:odd:col-span-1"
            >
              <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] ${a.tint}`}>
                <Icon className="h-4 w-4" />
              </div>
              <span className="min-w-0 flex-1 line-clamp-2 text-[13px] leading-tight font-medium text-foreground">{t(a.labelKey as string)}</span>
            </Link>
          )
        })}
      </div>
    </div>
  )
}
