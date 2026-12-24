"use client"

import * as React from "react"
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog"
import { useDirection } from "@/components/app-direction"

import { cn } from "@/lib/utils"
import { useExitGhost } from "@/components/ui/use-exit-ghost"
import { firstFocus } from "@/components/ui/window-focus"
import { Button } from "@/components/ui/button"
import { SheetGrabber } from "@/components/ui/sheet-grabber"
import { HoldWhileLeaving, useWindowOpen, WindowOpen } from "@/components/ui/window-hold"
import { XIcon } from "lucide-react"
import { useTranslations } from "next-intl"

/** Localised "Close" text for the built-in close buttons. */
function CloseLabel() {
  const t = useTranslations("UiPrimitives")
  return <>{t("close")}</>
}

function Sheet({ open: asked, ...props }: SheetPrimitive.Root.Props) {
  const open = useWindowOpen(asked)
  return (
    <WindowOpen value={open}>
      <SheetPrimitive.Root data-slot="sheet" open={open} {...props} />
    </WindowOpen>
  )
}

function SheetTrigger({ ...props }: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({ ...props }: SheetPrimitive.Close.Props) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetPortal({ ...props }: SheetPrimitive.Portal.Props) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />
}

function SheetOverlay({ className, ref, ...props }: SheetPrimitive.Backdrop.Props) {
  return (
    <SheetPrimitive.Backdrop
      ref={useExitGhost(ref)}
      data-slot="sheet-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-background/10 transition-opacity duration-(--motion-base) ease-(--motion-ease-out) data-ending-style:opacity-0 data-starting-style:opacity-0 supports-backdrop-filter:backdrop-blur-xs",
        className
      )}
      {...props}
    />
  )
}

/** Side-sheet widths from 640px up; below that a side sheet is full width. xl/2xl suit tables and two-pane forms. */
export const SHEET_SIZES = {
  sm: "data-[side=left]:sm:max-w-sm data-[side=right]:sm:max-w-sm",
  md: "data-[side=left]:sm:max-w-md data-[side=right]:sm:max-w-md",
  lg: "data-[side=left]:sm:max-w-xl data-[side=right]:sm:max-w-xl",
  xl: "data-[side=left]:sm:max-w-3xl data-[side=right]:sm:max-w-3xl",
  "2xl": "data-[side=left]:sm:max-w-5xl data-[side=right]:sm:max-w-5xl",
} as const

/**
 * A see-through sheet that slides over the page for a task. Side sheets have rounded leading corners
 * (full width on phones); side="bottom" has rounded top corners and a grab handle. `size` sets a side
 * sheet's width (default "sm"); a className max-width still wins. In a right-to-left language "left" and
 * "right" swap; `data-side` always names the real side of the screen.
 */
function SheetContent({
  className,
  ref,
  children,
  side = "right",
  size = "sm",
  showCloseButton = true,
  ...props
}: SheetPrimitive.Popup.Props & {
  side?: "top" | "right" | "bottom" | "left"
  size?: keyof typeof SHEET_SIZES
  showCloseButton?: boolean
}) {
  const ghostRef = useExitGhost(ref)
  const rtl = useDirection() === "rtl"
  const physicalSide = rtl && side === "right" ? "left" : rtl && side === "left" ? "right" : side
  return (
    <SheetPortal>
      <SheetOverlay />
      <SheetPrimitive.Popup
        ref={ghostRef}
        data-slot="sheet-content"
        initialFocus={firstFocus}
        data-side={physicalSide}
        data-size={size}
        className={cn(
          "material-sheet data-closed:pointer-events-none fixed z-50 flex flex-col gap-4 border-border bg-clip-padding text-sm text-popover-foreground shadow-[0_24px_80px_rgb(0_0_0/0.22)] transition duration-(--motion-base) ease-(--motion-ease-out) data-ending-style:opacity-0 data-starting-style:opacity-0",
          // The window itself never shows a focus ring, and hidden inputs inside a scrolling body stay in it (a second scroll bar otherwise).
          "focus-visible:outline-none [&_.overflow-y-auto:not(.absolute,.sticky,.fixed)]:relative",
          "data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:max-h-[calc(100dvh-2rem)] data-[side=bottom]:rounded-t-sheet data-[side=bottom]:border-t data-[side=bottom]:pb-[env(safe-area-inset-bottom)] data-[side=bottom]:data-ending-style:translate-y-full data-[side=bottom]:data-starting-style:translate-y-full",
          "data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:rounded-b-sheet data-[side=top]:border-b data-[side=top]:data-ending-style:-translate-y-full data-[side=top]:data-starting-style:-translate-y-full",
          // eslint-disable-next-line no-restricted-syntax -- data-side is the real side of the screen
          "data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-full data-[side=left]:sm:w-3/4 data-[side=left]:border-r data-[side=left]:sm:rounded-r-sheet data-[side=left]:data-ending-style:-translate-x-full data-[side=left]:data-starting-style:-translate-x-full",
          // eslint-disable-next-line no-restricted-syntax -- data-side is the real side of the screen
          "data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:sm:w-3/4 data-[side=right]:border-l data-[side=right]:sm:rounded-l-sheet data-[side=right]:data-ending-style:translate-x-full data-[side=right]:data-starting-style:translate-x-full",
          SHEET_SIZES[size],
          className
        )}
        {...props}
      >
        {side !== "top" && <SheetGrabber />}
        {side === "bottom" && (
          <div
            aria-hidden
            data-slot="sheet-handle"
            className="mx-auto mt-2 -mb-2 h-1.5 w-9 shrink-0 rounded-full bg-muted-foreground/30"
          />
        )}
        <HoldWhileLeaving>{children}</HoldWhileLeaving>
        {showCloseButton && (
          <SheetPrimitive.Close
            data-slot="sheet-close"
            render={
              <Button
                variant="ghost"
                className="absolute top-3 end-3"
                size="icon-sm"
              />
            }
          >
            <XIcon
            />
            <span className="sr-only">
              <CloseLabel />
            </span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Popup>
    </SheetPortal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-0.5 p-4", className)}
      {...props}
    />
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  )
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn(
        "font-heading text-base font-medium text-foreground",
        className
      )}
      {...props}
    />
  )
}

function SheetDescription({
  className,
  ...props
}: SheetPrimitive.Description.Props) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
}
