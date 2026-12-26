/**
 * When the builder saves the draft by itself, and what an answer of the server means for it. Saving a draft makes no entry in History, but
 * every save loads the whole builder view again and shares a limit of 30 requests a minute with publishing, so the pauses are long.
 */

/** After the last change. */
export const IDLE_MS = 4_000;
/** Between two automatic saves. */
export const GAP_MS = 15_000;
/** After each failed try in a row; then it stops until something changes, the connection is back or the owner tries again. */
export const RETRY_MS = [15_000, 30_000, 60_000, 120_000, 300_000];

export interface SaveTimes {
  editedAt: number;
  /** The end of the last try, 0 before the first. */
  triedAt: number;
  /** Failed tries in a row. */
  failures: number;
  /** What the server asked to wait after the last try. */
  wait: number;
}

/** When to save next, or null when there is nothing to wait for. */
export function saveDue({ editedAt, triedAt, failures, wait }: SaveTimes): number | null {
  const idle = editedAt + IDLE_MS;
  if (!triedAt) return idle;
  if (failures > RETRY_MS.length && editedAt <= triedAt) return null;
  const pause = failures ? RETRY_MS[Math.min(failures, RETRY_MS.length) - 1] : GAP_MS;
  return Math.max(idle, triedAt + Math.max(pause, wait));
}

/**
 * `conflict`: someone saved a newer draft. `other`: the browser's session is in another shop now. `refused`: the same document would be refused again. `failed`: worth another try (no connection,
 * a server that is down, too many requests, a session that is being renewed).
 */
export type Outcome = "ok" | "conflict" | "other" | "refused" | "failed";
/** `status` 0: no answer came. */
export function outcomeOf({ ok, status, code }: { ok: boolean; status: number; code?: string }): Outcome {
  if (ok) return "ok";
  if (code === "conflict") return "conflict";
  if (code === "other_shop") return "other";
  return status >= 400 && status < 500 && ![401, 408, 429].includes(status) ? "refused" : "failed";
}

const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, inner]) => inner !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, inner]) => [key, sorted(inner)]));
};
/** The same content; the database gives the keys back in an order of its own. */
export const sameDocument = (a: unknown, b: unknown): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/**
 * The documents from before a newer draft was opened. Undo can bring them back, but saving one of them by itself would put it over the
 * draft someone else saved: `held` until the owner saves, or steps forward again.
 */
export class OldVersions {
  private old = new WeakSet<object>();
  held = false;
  /** A newer draft was opened over these. */
  opened(documents: object[]) { this.old = new WeakSet(documents); this.held = false; }
  /** Undo or redo came to this one. */
  stepped(document: object) { this.held = this.old.has(document); }
  /** A change on top of an old one is as old. */
  changed(document: object) { if (this.held) this.old.add(document); }
  /** The owner saved, published, or took the draft of the server. */
  settled() { this.opened([]); }
}
