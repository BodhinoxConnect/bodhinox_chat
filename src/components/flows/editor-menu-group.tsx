"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { DropdownMenuGroup, DropdownMenuLabel } from "@/components/ui/dropdown-menu";

/** The header's ⋮ items by group, for the version bar to place around its own. */
export interface EditorMenuParts {
  /** Dry run, Test mode. */
  test: ReactNode;
  /** The Canvas / Simple builder switch (null on phones). */
  view: ReactNode;
  /** Settings, Save now, Duplicate, Convert, Runs. */
  flow: ReactNode;
  /** Delete forever. */
  bottom: ReactNode;
}

/**
 * One headed group of the flow editor's ⋮ menu (Test, Flow, Danger): a short
 * sentence-case heading, then its items. Nothing when it has no items.
 */
export function EditorMenuGroup({ group, children }: { group: "test" | "flow" | "danger"; children: ReactNode }) {
  const t = useTranslations("Flows.header.menuGroup");
  if (!children) return null;
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel className="text-xs font-semibold normal-case tracking-normal">{t(group)}</DropdownMenuLabel>
      {children}
    </DropdownMenuGroup>
  );
}
