/** Form fields as one grouped card (the macOS settings look): the label on the left, its control on the right. */

import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export function FormRows({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("divide-y divide-separator rounded-2xl bg-muted/60 px-3", className)}>{children}</div>;
}

export function FormRow({ label, help, htmlFor, children }: {
  label: ReactNode;
  help?: ReactNode;
  /** The control's id. Without it, name the control itself. */
  htmlFor?: string;
  children: ReactNode;
}) {
  const Name = htmlFor ? "label" : "span";
  return (
    // The label takes the spare room (999 to 1), so on phones a control that wraps under it fills its own line.
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1 py-1.5 max-sm:[&>:not([role=switch])]:grow">
      <span className="min-w-24 flex-1 max-sm:grow-[999]!">
        <Name htmlFor={htmlFor} className="block text-[13px] font-medium text-foreground">{label}</Name>
        {help && <span className="block text-xs text-muted-foreground">{help}</span>}
      </span>
      {children}
    </div>
  );
}
