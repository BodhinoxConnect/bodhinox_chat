"use client";

import { Check } from "lucide-react";
import { useTranslations } from "next-intl";

import { useTheme } from "@/hooks/use-theme";
import { THEMES } from "@/lib/themes";
import { SettingsRow } from "./settings-row";

/**
 * The accent-colour row, for any settings card (Your profile shows it): one circle per colour, the
 * chosen one ringed and checked, its name beneath. Native radios, so the arrow keys move between them.
 * Applies and persists immediately through useTheme (localStorage, device-scoped; the boot script in
 * layout.tsx replays it before first paint). It is not part of any form draft, so it never raises the
 * Unsaved changes bar. Light or dark mode is switched in the top bar.
 */
export function AccentColorRow() {
  const { theme, setTheme } = useTheme();
  const t = useTranslations("Settings.appearance");

  return (
    <SettingsRow label={t("accentColor")} hint={t("accentColorHint")}>
      <div role="radiogroup" aria-label={t("accentColor")}>
        <div className="flex flex-wrap gap-x-0.5 gap-y-1">
          {THEMES.map(({ id, name, swatch }) => (
            <label key={id} title={name} className="relative grid h-9 w-8.5 cursor-pointer place-items-center rounded-full pointer-coarse:size-11">
              <input
                type="radio"
                name="accent-color"
                value={id}
                checked={id === theme}
                onChange={() => setTheme(id)}
                aria-label={t("useTheme", { name })}
                className="peer sr-only"
              />
              <span
                aria-hidden
                className="grid size-8 place-items-center rounded-full text-white ring-offset-2 ring-offset-grouped-surface transition-transform duration-150 peer-checked:ring-2 peer-focus-visible:ring-3 peer-focus-visible:ring-ring/60 hover:scale-110 motion-reduce:transition-none"
                style={{ background: swatch, "--tw-ring-color": id === theme ? swatch : undefined } as React.CSSProperties}
              >
                {id === theme ? <Check className="size-4 drop-shadow-[0_1px_1px_rgb(0_0_0/0.45)]" strokeWidth={3} /> : null}
              </span>
            </label>
          ))}
        </div>
        <p className="mt-2 text-sm text-foreground">{THEMES.find((item) => item.id === theme)?.name}</p>
      </div>
    </SettingsRow>
  );
}
