"use client";

// The phone for the Instagram screens (the Quick automations wizard): the same
// handset as the flow Preview (flows/phone-frame), so every phone in
// Automation looks and measures the same. Its screen follows the app's light
// and dark mode, as Instagram does on the customer's phone. Drawn here: no
// third-party device artwork.

import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import { Handset, PHONE_SKIN } from "@/components/flows/phone-frame";

export function AndroidPhone({ header, children, footer, className, label }: {
  /** The app bar under the status bar (back arrow, title). */
  header?: ReactNode;
  children: ReactNode;
  /** Pinned above the home indicator (a message box, for example). */
  footer?: ReactNode;
  className?: string;
  /** The accessible name of the preview. */
  label: string;
}) {
  const skin = PHONE_SKIN.instagram;
  return (
    <Handset channel="instagram" label={label} className={cn("mx-auto", className)}>
      {header && <div className={cn("shrink-0 border-b", skin.line)}>{header}</div>}
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      {footer && <div className="shrink-0">{footer}</div>}
    </Handset>
  );
}
