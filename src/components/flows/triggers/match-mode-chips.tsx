"use client";

/**
 * How typed keywords match, as a row of chips (one radio group): is,
 * contains, whole word, begins with, does not contain. The keyword trigger
 * offers all of them (and "pattern" for a regex); Instagram's comment and
 * reply triggers offer contains and is. `ignoresCase` adds the short note
 * the matchers allow: Instagram always compares lower-cased text, the
 * keyword trigger unless "Match case" is on.
 */

import { useState } from "react";
import { useTranslations } from "next-intl";

import { cn } from "@/lib/utils";

/** Every match mode the keyword trigger stores (`match_type`), in the order the chips show. */
export const KEYWORD_MATCH_MODES = ["exact", "contains", "word", "starts_with", "not_contains", "regex"] as const;
export type KeywordMatchMode = (typeof KEYWORD_MATCH_MODES)[number];

/** The match modes most people need; the others wait behind "More" (shown at once when one of them is picked). */
export const COMMON_MATCH_MODES: readonly KeywordMatchMode[] = ["contains", "exact", "starts_with"];

export function MatchModeChips<M extends KeywordMatchMode>({ modes, common, value, onChange, label, ignoresCase }: {
  modes: readonly M[];
  /** When given, only these (and the picked mode) show until "More" is pressed. */
  common?: readonly KeywordMatchMode[];
  value: M;
  onChange: (mode: M) => void;
  /** The radio group's name for screen readers. */
  label: string;
  ignoresCase?: boolean;
}) {
  // Modes are generic here, so read the keys as plain strings.
  const t = useTranslations("Flows.builder.matchModes") as unknown as (key: string) => string;
  const [all, setAll] = useState(false);
  const shown = !common || all ? modes : modes.filter((mode) => common.includes(mode) || mode === value);
  const hidden = modes.length - shown.length;
  return (
    <div className="flex flex-col gap-1">
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1" data-testid="match-modes">
        {shown.map((mode) => {
          const active = mode === value;
          return (
            <button key={mode} type="button" role="radio" aria-checked={active} title={t(`${mode}.help`)} data-mode={mode}
              onClick={() => { if (!active) onChange(mode); }}
              className={cn("rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-primary",
                active ? "border-primary bg-primary-soft text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground")}>
              {t(`${mode}.label`)}
            </button>
          );
        })}
        {hidden > 0 && (
          <button type="button" onClick={() => setAll(true)} data-testid="match-modes-more"
            className="rounded-full px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary-soft focus-visible:outline-2 focus-visible:outline-primary">
            {t("more")}
          </button>
        )}
      </div>
      {ignoresCase && <p className="text-[10.5px] text-muted-foreground">{t("ignoresCase")}</p>}
    </div>
  );
}
