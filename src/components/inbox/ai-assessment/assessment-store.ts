'use client';

// One read of a conversation's stored AI assessment, shared by the chat header's lead chip
// and the contact panel's Khaga section (risk R8): a read already in flight is joined, and a
// recent answer is reused, so opening a chat calls GET /api/ai/assess/conversation/{id} once.

import { useSyncExternalStore } from 'react';
import { authFetch } from '@/lib/auth/client';
import type { AssessmentPanelData } from './assessment-panel';

export type AssessmentRead =
  | { kind: 'ok'; enabled: boolean; assessment: AssessmentPanelData | null }
  /** 403 / 404: hidden for this member (role, ai.assist restriction) or not their conversation. */
  | { kind: 'hidden' };

type Entry = { read?: AssessmentRead; at: number; inflight?: Promise<AssessmentRead | undefined> };

/** The last few conversations' reads; older ones are forgotten. */
const MAX_ENTRIES = 20;
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((listener) => listener());

function remember(conversationId: string, entry: Entry) {
  entries.delete(conversationId);
  entries.set(conversationId, entry);
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string);
}

/**
 * The stored assessment, read at most once per `maxAgeMs`: a read in flight is joined, a
 * newer one reused. `undefined` when the read failed (advisory: callers keep what they show).
 */
export function readAssessment(
  conversationId: string,
  maxAgeMs: number,
  fetcher: (url: string) => Promise<Response> = authFetch,
  now: () => number = Date.now,
): Promise<AssessmentRead | undefined> {
  const entry = entries.get(conversationId);
  if (entry?.inflight) return entry.inflight;
  if (entry?.read && now() - entry.at <= maxAgeMs) return Promise.resolve(entry.read);
  const inflight = fetcher(`/api/ai/assess/conversation/${encodeURIComponent(conversationId)}`)
    .then(async (res): Promise<AssessmentRead | undefined> => {
      if (res.status === 403 || res.status === 404) return { kind: 'hidden' };
      if (!res.ok) return undefined;
      const body = (await res.json().catch(() => null)) as { enabled?: unknown; assessment?: AssessmentPanelData | null } | null;
      if (!body) return undefined;
      return { kind: 'ok', enabled: body.enabled === true, assessment: body.assessment ?? null };
    })
    .catch(() => undefined)
    .then((read) => {
      const current = entries.get(conversationId);
      if (current?.inflight === inflight) {
        remember(conversationId, read ? { read, at: now() } : { read: current.read, at: current.at });
        notify();
      }
      return read;
    });
  remember(conversationId, { read: entry?.read, at: entry?.at ?? 0, inflight });
  return inflight;
}

/** The last read of a conversation's assessment (re-renders when a new one lands). */
export function useAssessmentRead(conversationId: string | null | undefined): AssessmentRead | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => (conversationId ? entries.get(conversationId)?.read : undefined),
    () => undefined,
  );
}

/** Test hook: forget every read. */
export function resetAssessmentStoreForTests() {
  entries.clear();
}
