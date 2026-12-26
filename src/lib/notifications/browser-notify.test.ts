import { afterEach, describe, expect, it, vi } from "vitest";

import {
  claimSoundSlot,
  shouldPlaySound,
  SOUND_STAMP_STORAGE_KEY,
  BODY_MAX_CHARS,
  BROWSER_NOTIFY_STORAGE_KEY,
  DEDUPE_WINDOW_MS,
  DEFAULT_NOTIFICATION_LABELS,
  buildNotificationContent,
  conversationHref,
  getNotificationPermission,
  requestBrowserNotificationPermission,
  pickContactDisplayName,
  readBrowserNotifyPref,
  shouldNotifyForMessage,
  truncateBody,
  viewedConversationFromLocation,
  writeBrowserNotifyPref,
  type NotifiableMessage,
} from "./browser-notify";

const NOW = new Date("2026-09-13T10:00:00.000Z").getTime();

function customerMsg(over: Partial<NotifiableMessage> = {}): NotifiableMessage {
  return {
    id: "m1",
    conversation_id: "c1",
    sender_type: "customer",
    content_type: "text",
    content_text: "Hi, is the blue one still in stock?",
    ...over,
  };
}

describe("shouldNotifyForMessage", () => {
  it("notifies for a customer message when the tab is hidden", () => {
    const seen = new Map<string, number>();
    expect(
      shouldNotifyForMessage(customerMsg(), {
        documentVisible: false,
        viewingConversationId: "c1",
        seen,
        now: NOW,
      }),
    ).toBe(true);
  });

  it("notifies when visible but a different conversation is open", () => {
    expect(
      shouldNotifyForMessage(customerMsg(), {
        documentVisible: true,
        viewingConversationId: "other",
        seen: new Map(),
        now: NOW,
      }),
    ).toBe(true);
  });

  it("notifies when visible on a non-inbox page (no conversation open)", () => {
    expect(
      shouldNotifyForMessage(customerMsg(), {
        documentVisible: true,
        viewingConversationId: null,
        seen: new Map(),
        now: NOW,
      }),
    ).toBe(true);
  });

  it("stays silent when the user is already viewing that conversation", () => {
    expect(
      shouldNotifyForMessage(customerMsg(), {
        documentVisible: true,
        viewingConversationId: "c1",
        seen: new Map(),
        now: NOW,
      }),
    ).toBe(false);
  });

  it("ignores agent and bot messages", () => {
    for (const sender_type of ["agent", "bot"] as const) {
      const seen = new Map<string, number>();
      expect(
        shouldNotifyForMessage(customerMsg({ sender_type }), {
          documentVisible: false,
          viewingConversationId: null,
          seen,
          now: NOW,
        }),
      ).toBe(false);
      // Our own sends never enter the dedupe map.
      expect(seen.size).toBe(0);
    }
  });

  it("dedupes a replayed INSERT for the same id inside the window", () => {
    const seen = new Map<string, number>();
    const opts = { documentVisible: false, viewingConversationId: null, seen };
    expect(shouldNotifyForMessage(customerMsg(), { ...opts, now: NOW })).toBe(true);
    expect(
      shouldNotifyForMessage(customerMsg(), { ...opts, now: NOW + 1_000 }),
    ).toBe(false);
    // A different message id is unaffected.
    expect(
      shouldNotifyForMessage(customerMsg({ id: "m2" }), { ...opts, now: NOW + 1_000 }),
    ).toBe(true);
  });

  it("forgets an id once the dedupe window has passed", () => {
    const seen = new Map<string, number>();
    const opts = { documentVisible: false, viewingConversationId: null, seen };
    shouldNotifyForMessage(customerMsg(), { ...opts, now: NOW });
    expect(
      shouldNotifyForMessage(customerMsg(), {
        ...opts,
        now: NOW + DEDUPE_WINDOW_MS + 1,
      }),
    ).toBe(true);
    // The stale entry was pruned rather than accumulating forever.
    expect(seen.size).toBe(1);
  });

  it("keeps a suppressed message suppressed if it replays after the user leaves", () => {
    const seen = new Map<string, number>();
    // First arrival: user is looking at the thread -> silent.
    expect(
      shouldNotifyForMessage(customerMsg(), {
        documentVisible: true,
        viewingConversationId: "c1",
        seen,
        now: NOW,
      }),
    ).toBe(false);
    // Replay 2s later after switching tabs: still the same message.
    expect(
      shouldNotifyForMessage(customerMsg(), {
        documentVisible: false,
        viewingConversationId: null,
        seen,
        now: NOW + 2_000,
      }),
    ).toBe(false);
  });
});

describe("buildNotificationContent", () => {
  it("uses the contact name as title and the text as body", () => {
    expect(buildNotificationContent(customerMsg(), "Ada Lovelace")).toEqual({
      title: "Ada Lovelace",
      body: "Hi, is the blue one still in stock?",
    });
  });

  it("falls back to a generic title without a contact name", () => {
    expect(buildNotificationContent(customerMsg(), null).title).toBe(
      DEFAULT_NOTIFICATION_LABELS.fallbackTitle,
    );
    expect(buildNotificationContent(customerMsg(), "   ").title).toBe(
      DEFAULT_NOTIFICATION_LABELS.fallbackTitle,
    );
  });

  it("describes media types in plain words", () => {
    const cases: [NotifiableMessage["content_type"], string][] = [
      ["image", "📷 Photo"],
      ["audio", "🎤 Voice message"],
      ["video", "🎬 Video"],
      ["document", "📄 Document"],
      ["location", "📍 Location"],
      ["template", "📋 Template"],
    ];
    for (const [content_type, label] of cases) {
      expect(
        buildNotificationContent(
          customerMsg({ content_type, content_text: null }),
          "Ada",
        ).body,
      ).toBe(label);
    }
  });

  it("appends a media caption after the descriptor", () => {
    expect(
      buildNotificationContent(
        customerMsg({ content_type: "image", content_text: "the receipt" }),
        "Ada",
      ).body,
    ).toBe("📷 Photo · the receipt");
  });

  it("uses the tapped option text for interactive replies", () => {
    expect(
      buildNotificationContent(
        customerMsg({ content_type: "interactive", content_text: "Yes, book it" }),
        "Ada",
      ).body,
    ).toBe("Yes, book it");
  });

  it("accepts caller-supplied (translated) labels", () => {
    const labels = {
      ...DEFAULT_NOTIFICATION_LABELS,
      fallbackTitle: "새 메시지",
      audio: "🎤 음성 메시지",
    };
    const out = buildNotificationContent(
      customerMsg({ content_type: "audio", content_text: null }),
      null,
      labels,
    );
    expect(out).toEqual({ title: "새 메시지", body: "🎤 음성 메시지" });
  });

  it("truncates long bodies to roughly the limit", () => {
    const long = "word ".repeat(60).trim(); // 299 chars
    const { body } = buildNotificationContent(
      customerMsg({ content_text: long }),
      "Ada",
    );
    expect(body.length).toBeLessThanOrEqual(BODY_MAX_CHARS + 1);
    expect(body.endsWith("…")).toBe(true);
  });
});

describe("truncateBody", () => {
  it("returns short text untouched apart from whitespace collapsing", () => {
    expect(truncateBody("  hello\n\nworld  ")).toBe("hello world");
  });

  it("cuts on a word boundary when one is near the limit", () => {
    const text = `${"a".repeat(100)} ${"b".repeat(50)}`;
    expect(truncateBody(text)).toBe(`${"a".repeat(100)}…`);
  });

  it("hard-cuts a single giant token", () => {
    const text = "x".repeat(400);
    expect(truncateBody(text)).toBe(`${"x".repeat(BODY_MAX_CHARS)}…`);
  });
});

describe("pickContactDisplayName", () => {
  it("prefers name, then @username, then phone", () => {
    expect(
      pickContactDisplayName({ name: "Ada", wa_username: "ada", phone: "+1" }),
    ).toBe("Ada");
    expect(pickContactDisplayName({ name: "", wa_username: "ada", phone: "+1" })).toBe(
      "@ada",
    );
    expect(pickContactDisplayName({ name: null, wa_username: null, phone: "+1" })).toBe(
      "+1",
    );
  });

  it("returns null when nothing is usable", () => {
    expect(pickContactDisplayName(null)).toBeNull();
    expect(pickContactDisplayName({ name: " ", wa_username: "", phone: "" })).toBeNull();
  });
});

describe("viewedConversationFromLocation", () => {
  it("reads ?c= only on the inbox route", () => {
    expect(viewedConversationFromLocation("/inbox", "?c=abc")).toBe("abc");
    expect(viewedConversationFromLocation("/inbox/", "?c=abc")).toBe("abc");
    expect(viewedConversationFromLocation("/inbox", "")).toBeNull();
    expect(viewedConversationFromLocation("/dashboard", "?c=abc")).toBeNull();
    expect(viewedConversationFromLocation("/inbox-archive", "?c=abc")).toBeNull();
  });
  it("reads ?c= on each channel's inbox too", () => {
    expect(viewedConversationFromLocation("/whatsapp/inbox", "?c=abc")).toBe("abc");
    expect(viewedConversationFromLocation("/instagram/inbox/", "?filter=unread&c=abc")).toBe("abc");
    expect(viewedConversationFromLocation("/whatsapp/flows", "?c=abc")).toBeNull();
    expect(viewedConversationFromLocation("/sms/inbox", "?c=abc")).toBeNull();
  });
});

describe("conversationHref", () => {
  it("matches the inbox deep-link param", () => {
    expect(conversationHref("c1")).toBe("/inbox?c=c1");
  });
});

describe("browser-only helpers without a window", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("bounds permission prompts that never resolve in an embedded browser", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { Notification: {
      permission: "default",
      requestPermission: () => new Promise(() => {}),
    } });
    const result = requestBrowserNotificationPermission(100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toBe("timeout");
  });

  it("returns the browser permission result and clears its timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { Notification: {
      permission: "default",
      requestPermission: vi.fn().mockResolvedValue("granted"),
    } });
    await expect(requestBrowserNotificationPermission()).resolves.toBe("granted");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("report unsupported / off during SSR", () => {
    expect(typeof window).toBe("undefined");
    expect(getNotificationPermission()).toBe("unsupported");
    expect(readBrowserNotifyPref()).toBe(false);
    expect(() => writeBrowserNotifyPref(true)).not.toThrow();
  });

  it("round-trip the preference through localStorage when a window exists", () => {
    const store = new Map<string, string>();
    const events: string[] = [];
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
      dispatchEvent: (e: { type: string }) => {
        events.push(e.type);
        return true;
      },
    });
    vi.stubGlobal("Event", class { constructor(public type: string) {} });

    expect(readBrowserNotifyPref()).toBe(false);
    writeBrowserNotifyPref(true);
    expect(store.get(BROWSER_NOTIFY_STORAGE_KEY)).toBe("1");
    expect(readBrowserNotifyPref()).toBe(true);
    writeBrowserNotifyPref(false);
    expect(store.has(BROWSER_NOTIFY_STORAGE_KEY)).toBe(false);
    expect(readBrowserNotifyPref()).toBe(false);
    expect(events).toHaveLength(2);
  });

  it("report unsupported when window lacks Notification", () => {
    vi.stubGlobal("window", {});
    expect(getNotificationPermission()).toBe("unsupported");
  });
});

describe("message sound burst limit (v3.0-g)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("allows one sound every 3 seconds, and any after the clock went back", () => {
    expect(shouldPlaySound(null, 10_000)).toBe(true);
    expect(shouldPlaySound(10_000, 10_000)).toBe(false);
    expect(shouldPlaySound(10_000, 12_999)).toBe(false);
    expect(shouldPlaySound(10_000, 13_000)).toBe(true);
    expect(shouldPlaySound(10_000, 9_000)).toBe(true);
  });

  it("lets one of five calls in a second through, and the next after 3 seconds", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) } });
    const t = 1_000_000;
    expect([0, 200, 400, 600, 800].filter((ms) => claimSoundSlot(t + ms))).toEqual([0]);
    expect(store.get(SOUND_STAMP_STORAGE_KEY)).toBe(String(t));
    expect(claimSoundSlot(t + 3_000)).toBe(true);
    // Another tab played: its stamp counts here too.
    store.set(SOUND_STAMP_STORAGE_KEY, String(t + 9_000));
    expect(claimSoundSlot(t + 10_000)).toBe(false);
  });

  it("lets one tab play when a message reaches several at the same moment and none sees the other's stamp yet", async () => {
    vi.useFakeTimers();
    // Web Locks as the browser shares them between tabs; localStorage as another process sees it: nothing written yet.
    let held = false;
    const request = vi.fn(async (_name: string, _options: unknown, run: (lock: unknown) => Promise<void>) => {
      if (held) return run(null);
      held = true;
      try { await run({}); } finally { held = false; }
    });
    const tab = async () => {
      vi.resetModules();
      return import("./browser-notify");
    };
    const [a, b] = [await tab(), await tab()];
    vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: () => undefined } });
    vi.stubGlobal("navigator", { locks: { request } });
    const play = vi.fn();
    const both = Promise.all([a.playInSoundSlot(play), b.playInSoundSlot(play)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(play).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await both;
    // Free again for the next message.
    await Promise.all([b.playInSoundSlot(play), vi.advanceTimersByTimeAsync(3_000)]);
    expect(play).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("falls back to the stamp when the browser has no Web Locks or refuses them", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) } });
    const play = vi.fn();
    for (const navigator of [{}, { locks: { request: async () => { throw new Error("SecurityError"); } } }]) {
      store.clear();
      vi.resetModules();
      const { playInSoundSlot } = await import("./browser-notify");
      vi.stubGlobal("navigator", navigator);
      play.mockClear();
      await playInSoundSlot(play);
      await playInSoundSlot(play);
      expect(play).toHaveBeenCalledTimes(1);
    }
  });

  it("still limits this tab when localStorage throws", () => {
    const blocked = () => { throw new Error("blocked"); };
    vi.stubGlobal("window", { localStorage: { getItem: blocked, setItem: blocked } });
    const t = 2_000_000;
    expect([0, 1_000, 2_999, 3_000].filter((ms) => claimSoundSlot(t + ms))).toEqual([0, 3_000]);
  });
});
