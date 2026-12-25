"use client";

/**
 * What was typed and cannot be used yet (own CSS with a mistake, half a video address). It never goes into the draft, so the draft can always
 * be saved, but it is still in its field after another part was looked at, and the check before publishing names it. It belongs to the value
 * the draft had then: once that is another one (undo, another version), the typed text is gone. Linked sections share it, like the rest.
 */
import { useSyncExternalStore } from "react";
import type { ShopSection } from "@/lib/commerce/shop-sections";

const texts = new Map<string, { text: string; saved: string | null }>();
const listeners = new Set<() => void>();
let version = 0;
const tell = () => { version++; listeners.forEach((listener) => listener()); };

export const unfinishedKey = (section: Pick<ShopSection, "id" | "linked">, field: "css" | "backVideo"): string => `${section.linked ?? section.id}.${field}`;

/** The text that waits in a field; null when there is none, or when the draft has another value since. */
export function unfinishedOf(key: string, saved: string | null): string | null {
  const entry = texts.get(key);
  return entry && entry.saved === saved ? entry.text : null;
}

export function keepUnfinished(key: string, text: string | null, saved: string | null): void {
  if (text !== null) texts.set(key, { text, saved });
  else if (!texts.delete(key)) return;
  tell();
}

/** Nothing of one shop waits in the next one. */
export function clearUnfinished(): void {
  if (!texts.size) return;
  texts.clear();
  tell();
}

const listen = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** Changes with every unfinished text, so what is made of them is made again. */
export const useUnfinished = (): number => useSyncExternalStore(listen, () => version, () => 0);
