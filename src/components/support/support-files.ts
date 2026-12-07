// Khaga Support composer limits, checked in the browser before anything is uploaded (plan §3):
// the allowlist (png, jpeg, webp, gif, pdf, txt, csv, log, json, docx, xlsx, mp4, webm), 10 MB per
// file, 5 files and 25 MB per message. The server checks all of it again and sniffs the bytes.

import { declaredType, SUPPORT_FILE_LIMITS } from "@/lib/support/file-sniff";
import type { SupportTicketStatus } from "@/lib/support/support-input";

export const ACCEPT = ".png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.csv,.log,.json,.docx,.xlsx,.mp4,.webm";

export type FileRefusal = "type" | "too_large" | "too_many" | "total";

export interface FileCheck<F> { accepted: F[]; refused: { file: F; reason: FileRefusal }[] }

/**
 * Which of the incoming files can join the message, given the sizes of the files already on it.
 * Files are taken in order until the per-message count or total runs out.
 */
export function checkFiles<F extends { name: string; type: string; size: number }>(currentSizes: readonly number[], incoming: readonly F[]): FileCheck<F> {
  const L = SUPPORT_FILE_LIMITS;
  let count = currentSizes.length;
  let total = currentSizes.reduce((a, b) => a + b, 0);
  const out: FileCheck<F> = { accepted: [], refused: [] };
  for (const file of incoming) {
    const reason: FileRefusal | null =
      !declaredType(file.name, file.type) ? "type"
        : file.size <= 0 || file.size > L.fileBytes ? "too_large"
        : count >= L.filesPerMessage ? "too_many"
        : total + file.size > L.messageBytes ? "total"
        : null;
    if (reason) { out.refused.push({ file, reason }); continue; }
    out.accepted.push(file);
    count += 1;
    total += file.size;
  }
  return out;
}

/** 1.2 MB, 340 KB, 12 B. */
export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** The ticket chip in a thread's header: In queue, Assigned, Waiting on you or Resolved (plan §12.5). */
export type TicketChip = "queue" | "assigned" | "waiting" | "resolved";

export function ticketChip(c: { ticketKey: string | null; ticketStatus: SupportTicketStatus | null; assigneeName: string | null }): TicketChip | null {
  if (!c.ticketKey || !c.ticketStatus) return null;
  switch (c.ticketStatus) {
    case "pending": return "waiting";
    case "solved":
    case "closed": return "resolved";
    case "new": return "queue";
    default: return c.assigneeName ? "assigned" : "queue";
  }
}
