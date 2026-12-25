"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useLocale } from "next-intl";

import { useAuth } from "@/hooks/use-auth";
import { useBrowserNotifications } from "@/hooks/use-browser-notifications";
import { authFetch } from "@/lib/auth/client";
import { reloadForRegion, syncLocale } from "@/lib/i18n/locale-client";
import { baseLocale } from "@/lib/i18n/locales";
import { connectMessageSoundTabs, MESSAGE_SOUND_EVENT, setMessageSound, type MessageSoundView } from "@/lib/notifications/message-sound-store";
import { QUIET_HOURS_EVENT, setQuietHours } from "@/lib/notifications/quiet-hours-store";

/**
 * Headless. Mount ONCE per signed-in dashboard tab (the dashboard
 * shell, below the auth gate) so desktop notifications for new customer
 * messages fire on every dashboard page, not just the inbox. It also loads
 * the member's quiet hours (which hold those alerts back) and message sound, and keeps the
 * interface language and region format in step with the member's or workspace's choice.
 */
export function BrowserNotificationsListener() {
  useBrowserNotifications();
  const { accountId } = useAuth();
  const router = useRouter();
  const locale = baseLocale(useLocale());
  // Once per workspace: later changes come from the settings forms, which reload after everything is saved.
  const regionChecked = useRef<string | null>(null);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    // A choice saved while the first load is on its way is newer than its answer.
    let soundSaved = false;
    let quietSaved = false;
    void authFetch("/api/notifications/preferences", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok || !live) return;
        const body = (await response.json()) as { quiet_hours?: Parameters<typeof setQuietHours>[0]; message_sound?: MessageSoundView };
        if (!quietSaved) setQuietHours(body.quiet_hours ?? null);
        if (!soundSaved) setMessageSound(body.message_sound ?? null);
      })
      .catch(() => undefined);
    void syncLocale().then((state) => {
      if (!live || !state) return;
      if (regionChecked.current !== accountId) {
        regionChecked.current = accountId;
        if (reloadForRegion(state)) return;
      }
      // Reload messages only when the shown language is not the chosen one.
      if (state.effective !== locale) router.refresh();
    });
    const onChange = (event: Event) => {
      quietSaved = true;
      setQuietHours((event as CustomEvent).detail ?? null);
    };
    const onSound = (event: Event) => {
      soundSaved = true;
      setMessageSound((event as CustomEvent).detail ?? null);
    };
    const leaveTabs = connectMessageSoundTabs(accountId);
    window.addEventListener(QUIET_HOURS_EVENT, onChange);
    window.addEventListener(MESSAGE_SOUND_EVENT, onSound);
    return () => {
      live = false;
      leaveTabs();
      window.removeEventListener(QUIET_HOURS_EVENT, onChange);
      window.removeEventListener(MESSAGE_SOUND_EVENT, onSound);
    };
  }, [accountId, router, locale]);

  return null;
}
