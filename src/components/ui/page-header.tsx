"use client"

/**
 * The page's large title and its actions (Apple's way): one <h1> per screen, one primary button top
 * right, every other action in a single "more" menu. A sentence-long text subtitle (a description
 * of the page) folds into an info button beside the title so the page starts with its content; a
 * short one (a count, a status) or any element stays visible under the title. `children` render as a row under the title for
 * filters or a segmented control. At phone width the title takes its own line and the actions sit
 * right below it, aligned right. With `titleInBar` the top bar already names the page: from lg the title is only read
 * out, and `children` (the view switch, search, filters) and the actions share one row.
 */

import * as React from "react"
import Link from "next/link"
import { MoreHorizontalIcon, type LucideIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { InfoHint } from "@/components/ui/info-hint"
import { PreviewPill } from "@/components/preview/preview-kit"

/** Longer than this, a text subtitle is a description, not a status line. */
const SHORT_SUBTITLE = 32

export type PageHeaderAction = {
  label: string
  onSelect?: () => void
  href?: string
  icon?: LucideIcon | React.ComponentType<{ className?: string }>
  destructive?: boolean
  disabled?: boolean
  /** A sample-data page: the entry carries the Preview pill. */
  preview?: boolean
}

export type PageHeaderProps = {
  title: string
  /** A small picture before the title. */
  leading?: React.ReactNode
  subtitle?: React.ReactNode
  primaryAction?: React.ReactNode
  moreActions?: PageHeaderAction[]
  children?: React.ReactNode
  /** The top bar shows this page's name, so from lg it is not said again. */
  titleInBar?: boolean
  className?: string
}

export function MoreMenu({ actions }: { actions: PageHeaderAction[] }) {
  const t = useTranslations("UiKit")
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="outline" size="icon" aria-label={t("more")} />}
      >
        <MoreHorizontalIcon aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-48">
        {actions.map((action) => {
          const Icon = action.icon
          const content = (
            <>
              {Icon ? <Icon className="size-4" /> : null}
              {action.label}
              {action.preview ? <PreviewPill className="ms-auto ps-2" /> : null}
            </>
          )
          return (
            <DropdownMenuItem
              key={action.label}
              variant={action.destructive ? "destructive" : "default"}
              disabled={action.disabled}
              onClick={action.onSelect}
              render={action.href ? <Link href={action.href} /> : undefined}
            >
              {content}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function PageHeader({
  title,
  leading,
  subtitle,
  primaryAction,
  moreActions,
  children,
  titleInBar = false,
  className,
}: PageHeaderProps) {
  const hasMore = !!moreActions && moreActions.length > 0
  const description = typeof subtitle === "string" && subtitle.length > SHORT_SUBTITLE ? subtitle : null
  const actions = hasMore || primaryAction ? (
    <div className="ms-auto flex shrink-0 items-center gap-2">
      {hasMore ? <MoreMenu actions={moreActions} /> : null}
      {primaryAction}
    </div>
  ) : null
  if (titleInBar) {
    return (
      <header data-slot="page-header" className={cn("mb-6 flex flex-wrap items-center gap-x-2 gap-y-3", className)}>
        <h1 className="text-large-title min-w-36 flex-1 text-balance text-foreground lg:sr-only">{title}</h1>
        {/* Phones: the actions beside the title, the tools on the row below. */}
        {children ? <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:gap-x-1.5 max-lg:order-last max-lg:w-full lg:flex-1">{children}</div> : null}
        {actions}
      </header>
    )
  }
  return (
    <header data-slot="page-header" className={cn("mb-6 flex flex-col gap-4", className)}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-36 flex-1 basis-0 sm:min-w-0 sm:basis-auto">
          <div className="flex items-center gap-1.5">
            {leading}
            <h1 className="text-large-title text-balance text-foreground">{title}</h1>
            {description ? <InfoHint slot="page-header-info" text={description} /> : null}
          </div>
          {subtitle && !description ? (
            <div className="mt-1 text-subhead text-muted-foreground">{subtitle}</div>
          ) : null}
        </div>
        {actions}
      </div>
      {children ? <div className="flex flex-wrap items-center gap-2">{children}</div> : null}
    </header>
  )
}
