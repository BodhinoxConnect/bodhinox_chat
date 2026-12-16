"use client";

import type React from "react";

import { useSyncExternalStore } from "react";
import { Toaster } from "sonner";
import { useDirection } from "@base-ui/react/direction-provider";
import { AlertTriangle, Check, Info, Loader2, X } from "lucide-react";

import { useTheme } from "@/hooks/use-theme";
import { DEFAULT_MODE } from "@/lib/themes";

// Returns false during SSR and the first hydration render, true after —
// the sanctioned (warning-free, no setState-in-effect) way to diverge
// server vs client. Lets us match the server-rendered default on first
// paint, then adopt the real mode.
const noopSubscribe = () => () => {};
function useIsClient() {
  return useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
}

/**
 * Toaster wrapper that tracks the active light/dark mode.
 *
 * Lives inside <ThemeProvider> (see layout.tsx) so it can read the
 * current mode and hand it to sonner. Colors are driven off the same
 * CSS tokens as the rest of the app, so a toast looks at home in
 * either mode without a second palette to maintain.
 *
 * The theme is gated behind `useIsClient`: the server renders
 * DEFAULT_MODE, so first client paint must too, otherwise a light-mode
 * user hydrates with a different sonner `theme` attribute than the
 * server emitted and React logs a hydration mismatch.
 */
/** A toast's icon: a small round tile in the kind's colour (the Apple look). */
function ToastIcon({ tone, children }: { tone: string; children: React.ReactNode }) {
  return <span className={`grid size-6 place-items-center rounded-full ${tone}`}>{children}</span>;
}

const ICONS = {
  success: <ToastIcon tone="bg-emerald-500 text-white"><Check className="size-3.5" strokeWidth={3} /></ToastIcon>,
  error: <ToastIcon tone="bg-red-500 text-white"><X className="size-3.5" strokeWidth={3} /></ToastIcon>,
  warning: <ToastIcon tone="bg-amber-500 text-white"><AlertTriangle className="size-3.5" strokeWidth={2.5} /></ToastIcon>,
  info: <ToastIcon tone="bg-sky-500 text-white"><Info className="size-3.5" strokeWidth={2.5} /></ToastIcon>,
  loading: <ToastIcon tone="bg-muted text-muted-foreground"><Loader2 className="size-3.5 animate-spin" /></ToastIcon>,
};

export function ThemedToaster() {
  const { mode } = useTheme();
  const isClient = useIsClient();
  const dir = useDirection();
  return (
    <Toaster
      dir={dir}
      theme={isClient ? mode : DEFAULT_MODE}
      // Apple-style: centred at the top, a frosted card with a coloured icon tile (studio.css .apple-toast).
      position="top-center"
      gap={8}
      icons={ICONS}
      toastOptions={{ className: "apple-toast" }}
    />
  );
}
