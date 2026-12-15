/**
 * WHATSAPP_CALL_ICE_SERVERS (web only, optional): a JSON array of STUN servers handed to the answering browser in
 * the claim response only. Unset or invalid means none ([]); an invalid value logs one fixed line, never the value.
 * TURN entries are dropped: their fixed username and password would be a long-lived credential in every agent's
 * browser. TURN needs short-lived credentials made on the server for each claim, which is not built.
 */
import { z } from 'zod';

export interface IceServer {
  urls: string | string[];
}

const MAX_SERVERS = 5;
const url = z.string().min(1).max(512).regex(/^stuns?:/i);
const server = z.object({
  urls: z.union([url, z.array(url).min(1).max(5)]),
}).strip();

let warned = false;
function warnOnce(): void {
  if (warned) return;
  warned = true;
  console.warn('[calls] ice servers invalid');
}

export function parseIceServers(env: Record<string, string | undefined> = process.env): IceServer[] {
  const raw = env.WHATSAPP_CALL_ICE_SERVERS?.trim();
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnOnce();
    return [];
  }
  if (!Array.isArray(parsed)) {
    warnOnce();
    return [];
  }
  const out: IceServer[] = [];
  let dropped = false;
  for (const entry of parsed) {
    const result = server.safeParse(entry);
    if (!result.success) {
      dropped = true;
      continue;
    }
    if (out.length < MAX_SERVERS) out.push(result.data);
  }
  if (dropped) warnOnce();
  return out;
}

/** Test hook: let the next invalid value warn again. */
export function resetIceWarningForTests(): void {
  warned = false;
}
