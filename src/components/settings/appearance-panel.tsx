"use client";

import { Check, Moon, Sun } from "lucide-react";

import { useTheme } from "@/hooks/use-theme";
import { MODES, THEMES, type Mode, type ThemeId } from "@/lib/themes";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import { SettingsPanelHead } from "./settings-panel-head";
import { SettingsGroup, SettingsRow } from "./settings-row";

/**
 * Appearance panel — light/dark mode + accent-color picker.
 *
 * One row card with two rows: a mode toggle (light / dark) and the
 * accent grid (the tiles keep their size). Either applies + persists immediately. No save button:
 * each change is a single attribute swap on <html>, there's nothing
 * to roll back.
 *
 * Persistence: localStorage only (device-scoped). The boot script in
 * layout.tsx replays both choices before first paint on subsequent
 * loads.
 */
export function AppearancePanel() {
  const { mode, setMode } = useTheme();
  const t = useTranslations("Settings.appearance");

  return (
    <section data-support-area="settings.appearance" className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t("title")}
        description={t("description")}
      />

      <SettingsGroup>
        <SettingsRow label={t("mode")} stacked>
          <div
            role="radiogroup"
            aria-label={t("colorMode")}
            className="grid grid-cols-1 gap-3 sm:grid-cols-2"
          >
            {MODES.map((m) => (
              <ModeCard
                key={m}
                mode={m}
                isActive={m === mode}
                onPick={() => setMode(m)}
              />
            ))}
          </div>
        </SettingsRow>
        <AccentColorRow />
      </SettingsGroup>
    </section>
  );
}

/**
 * The accent-colour row on its own, for any settings card (Your profile shows it).
 * Applies and persists immediately through useTheme (localStorage, device-scoped);
 * it is not part of any form draft, so it never raises the Unsaved changes bar.
 */
export function AccentColorRow() {
  const { theme, setTheme } = useTheme();
  const t = useTranslations("Settings.appearance");

  return (
    <SettingsRow label={t("accentColor")} hint={t("accentColorHint")} stacked>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {THEMES.map((tObj) => (
          <ThemeCard
            key={tObj.id}
            id={tObj.id}
            name={tObj.name}
            swatch={tObj.swatch}
            isActive={tObj.id === theme}
            onPick={() => setTheme(tObj.id)}
          />
        ))}
      </div>
    </SettingsRow>
  );
}

function ModeCard({
  mode,
  isActive,
  onPick,
}: {
  mode: Mode;
  isActive: boolean;
  onPick: () => void;
}) {
  const t = useTranslations("Settings.appearance");
  const isLight = mode === "light";
  const Icon = isLight ? Sun : Moon;
  return (
    <button
      type="button"
      role="radio"
      onClick={onPick}
      aria-checked={isActive}
      aria-label={t("useMode", { mode })}
      className={cn(
        "flex items-center gap-3 rounded-lg border bg-card p-4 text-left transition-colors",
        isActive
          ? "border-primary/60 ring-2 ring-primary/40"
          : "border-border hover:border-border hover:bg-muted/40",
      )}
    >
      <span
        aria-hidden
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-muted text-foreground"
      >
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1 truncate text-sm font-semibold capitalize text-foreground">
        {mode}
      </span>
      {isActive && <Check aria-hidden className="h-4 w-4 shrink-0 text-primary" />}
    </button>
  );
}

function ThemeCard({
  id,
  name,
  swatch,
  isActive,
  onPick,
}: {
  id: ThemeId;
  name: string;
  swatch: string;
  isActive: boolean;
  onPick: () => void;
}) {
  const t = useTranslations("Settings.appearance");
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={isActive}
      aria-label={t("useTheme", { name })}
      className={cn(
        "flex flex-col gap-3 rounded-lg border bg-card p-4 text-left transition-colors",
        isActive
          ? "border-primary/60 ring-2 ring-primary/40"
          : "border-border hover:border-border hover:bg-muted/40",
      )}
    >
      <div className="flex items-center justify-between">
        <span
          aria-hidden
          className="h-8 w-8 shrink-0 rounded-full"
          style={{
            background: swatch,
            boxShadow: "inset 0 0 0 1px oklch(1 0 0 / 0.15)",
          }}
        />
        {isActive && <Check aria-hidden className="h-4 w-4 shrink-0 text-primary" />}
      </div>
      <div className="text-sm font-semibold text-foreground">{name}</div>
      <div
        className="mt-1 flex h-2 overflow-hidden rounded-full"
        aria-hidden
      >
        <span className="flex-1" style={{ background: swatch }} />
        <span className="w-3 bg-muted-foreground/60" />
        <span className="w-3 bg-muted" />
        <span className="w-3 bg-card" />
      </div>
      <span className="sr-only">{t("themeId", { id })}</span>
    </button>
  );
}
