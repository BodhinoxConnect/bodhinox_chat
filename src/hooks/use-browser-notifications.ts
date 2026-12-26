"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { loadMuted, mutedNow, useMutedKey } from "@/components/inbox/chat-tools/muted-chats";
import { createClient } from "@/lib/data/client";
import type { Message } from "@/types";
import {
  DEFAULT_NOTIFICATION_LABELS,
  buildNotificationContent,
  conversationHref,
  getNotificationPermission,
  pickContactDisplayName,
  playInSoundSlot,
  readBrowserNotifyPref,
  shouldNotifyForMessage,
  subscribeBrowserNotifyPref,
  viewedConversationFromLocation,
  type NotificationLabels,
} from "@/lib/notifications/browser-notify";
import {
  canPlayMessageSound,
  currentMessageSound,
  messageSoundOn,
  playMessageSound,
  subscribeMessageSound,
  unlockMessageSound,
} from "@/lib/notifications/message-sound-store";
import { isQuietNow } from "@/lib/notifications/quiet-hours-store";

const serverSnapshot = () => false;

/**
 * The device-scoped "browser notifications" opt-in, kept in sync with
 * localStorage across this tab (settings toggle) and other tabs.
 */
export function useBrowserNotifyPref(): boolean {
  return useSyncExternalStore(
    subscribeBrowserNotifyPref,
    readBrowserNotifyPref,
    serverSnapshot,
  );
}

/**
 * Desktop notifications and the message sound (v3.0-g) for new inbound
 * customer messages. The two are independent choices with the same rules:
 * never for the chat that is open in a visible tab, nor in quiet hours.
 * A01: nor for a chat the member muted; mentions, assignments and calls
 * do not come through here, so they still alert.
 * The sound plays at most once every 3 seconds across tabs. Mount ONCE
 * per signed-in dashboard tab (the dashboard shell does this via
 * <BrowserNotificationsListener />) so alerts fire on any page.
 *
 * Listens for realtime INSERTs on `messages` — RLS scopes the stream to
 * the caller's account, same as useTotalUnread / useRealtime. Only
 * live events are considered: there is no initial fetch, so an existing
 * backlog never produces a burst of alerts on page load.
 *
 * Own channel name so it coexists with the inbox page's subscription
 * and the sidebar's unread counters.
 *
 * Fires only while a dashboard tab is open — there is no service worker
 * or Web Push here, so a closed browser stays quiet.
 */
export function useBrowserNotifications(): void {
  const enabled = useBrowserNotifyPref();
  const soundOn = useSyncExternalStore(subscribeMessageSound, messageSoundOn, serverSnapshot);
  const router = useRouter();
  const t = useTranslations("Settings.browserNotifications.labels");

  // Translated labels, read inside the async Realtime callback. Kept in
  // a ref (assigned in an effect, not during render) so a locale change
  // doesn't tear down and re-open the channel.
  const labelsRef = useRef<NotificationLabels>(DEFAULT_NOTIFICATION_LABELS);
  useEffect(() => {
    labelsRef.current = {
      fallbackTitle: t("fallbackTitle"),
      image: t("image"),
      audio: t("audio"),
      video: t("video"),
      document: t("document"),
      location: t("location"),
      template: t("template"),
    };
  });

  // Null while the chat tools are off: nothing is asked for and no alert waits.
  const mutedKey = useMutedKey();
  const mutedKeyRef = useRef(mutedKey);
  useEffect(() => {
    mutedKeyRef.current = mutedKey;
    if (mutedKey && (enabled || soundOn)) void loadMuted(mutedKey);
  }, [mutedKey, enabled, soundOn]);

  // Message ids already handled, for replay dedupe. Survives re-renders,
  // pruned by shouldNotifyForMessage.
  const seenRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const desktop = enabled && getNotificationPermission() !== "unsupported";
    if (!desktop && !soundOn) return;

    // Browsers allow sound only after the person has used the page. A tap counts on release, a mouse click on press.
    // Kept for as long as the sound is on: a phone suspends the audio again after a lock or a call.
    const gestures = ["pointerdown", "pointerup", "keydown"] as const;
    if (soundOn) for (const type of gestures) window.addEventListener(type, unlockMessageSound);

    const db = createClient();
    let cancelled = false;

    const notify = async (msg: Message) => {
      // One small select to put the contact's name in the title. A
      // failure here just means the generic fallback title.
      const { data } = await db
        .from("conversations")
        .select("contact:contacts(name, wa_username, phone)")
        .eq("id", msg.conversation_id)
        .maybeSingle();
      if (cancelled) return;

      const contact = (data as {
        contact?: { name?: string | null; wa_username?: string | null; phone?: string | null } | null;
      } | null)?.contact;
      const { title, body } = buildNotificationContent(
        msg,
        pickContactDisplayName(contact),
        labelsRef.current,
      );

      try {
        const notification = new Notification(title, {
          body,
          // One alert per conversation: a second message from the same
          // customer replaces the first instead of stacking.
          tag: msg.conversation_id,
          icon: "/icon",
        });
        notification.onclick = () => {
          window.focus();
          router.push(conversationHref(msg.conversation_id));
          notification.close();
        };
      } catch (err) {
        // Some browsers throw from the constructor (e.g. Android Chrome
        // requires a service worker). Non-fatal.
        console.error("[useBrowserNotifications] failed to show:", err);
      }
    };

    const channel = db
      .channel("browser-notifications")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "messages" },
        (payload) => {
          // The member's quiet hours (Settings › Notifications) hold desktop alerts and the sound back too.
          if (isQuietNow()) return;
          const msg = payload.new as unknown as Message;
          const shouldNotify = shouldNotifyForMessage(msg, {
            documentVisible: document.visibilityState === "visible",
            viewingConversationId: viewedConversationFromLocation(
              window.location.pathname,
              window.location.search,
            ),
            seen: seenRef.current,
          });
          if (!shouldNotify) return;
          const alert = () => {
            // Only a tab that can be heard takes the shared slot, so a silent tab never mutes another.
            const sound = currentMessageSound();
            if (sound?.enabled && canPlayMessageSound(sound.volume)) void playInSoundSlot(() => playMessageSound(sound.volume));
            // Re-check every time: the user can revoke permission in the
            // browser without the preference flipping.
            if (desktop && getNotificationPermission() === "granted") void notify(msg);
          };
          const muted = mutedKeyRef.current ? mutedNow(mutedKeyRef.current, msg.conversation_id) : false;
          if (muted === false) alert();
          else if (muted !== true) void muted.then((held) => { if (!held && !cancelled) alert(); });
        },
      )
      .subscribe();

    return () => {
      cancelled = true;
      for (const type of gestures) window.removeEventListener(type, unlockMessageSound);
      db.removeChannel(channel);
    };
  }, [enabled, soundOn, router]);
}
