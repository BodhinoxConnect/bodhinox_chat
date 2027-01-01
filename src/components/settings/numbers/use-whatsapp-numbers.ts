'use client';

// The workspace's WhatsApp numbers for pickers, the inbox and settings. Reads
// GET /api/whatsapp/numbers, which any member may call and which never carries
// tokens. Mounted components share one in-flight request and its result until
// reload() is called, so the inbox list, thread header and filters do not each
// fetch it. The shared result is reused for 30 seconds at most.

import { useCallback, useEffect, useState } from 'react';
import { authFetch } from '@/lib/auth/client';
import type { WhatsAppNumberDto } from '@/lib/whatsapp/number-admin';

export type { WhatsAppNumberDto };

const SHARE_MS = 30_000;
let cached: Promise<WhatsAppNumberDto[]> | null = null;
let cachedAt = 0;
const listeners = new Set<(numbers: WhatsAppNumberDto[]) => void>();
/** From the last answer: the caller may connect a number with an access token (owners, platform admins). */
let manualConnect = false;
/** From the last answer: the guide for a number with another provider is on. */
let moveGuide = false;

async function fetchNumbers(): Promise<WhatsAppNumberDto[]> {
  const res = await authFetch('/api/whatsapp/numbers', { cache: 'no-store' });
  if (!res.ok) return [];
  const body = (await res.json().catch(() => null)) as { numbers?: WhatsAppNumberDto[]; manualConnect?: unknown; moveGuide?: unknown } | null;
  manualConnect = body?.manualConnect === true;
  moveGuide = body?.moveGuide === true;
  return Array.isArray(body?.numbers) ? body.numbers : [];
}

function load(force: boolean): Promise<WhatsAppNumberDto[]> {
  if (force || !cached || Date.now() - cachedAt > SHARE_MS) {
    const request = fetchNumbers().catch(() => [] as WhatsAppNumberDto[]);
    cached = request;
    cachedAt = Date.now();
    void request.then((numbers) => {
      if (cached === request) listeners.forEach((notify) => notify(numbers));
    });
  }
  return cached;
}

export function useWhatsAppNumbers(): {
  numbers: WhatsAppNumberDto[];
  loading: boolean;
  reload: () => Promise<WhatsAppNumberDto[]>;
  /** The caller may connect a number by pasting an access token (owners and platform admins). */
  manualConnect: boolean;
  /** Offer "My number is with another provider" (NUMBER_MOVE_GUIDE_ENABLED). */
  moveGuide: boolean;
} {
  const [numbers, setNumbers] = useState<WhatsAppNumberDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [canConnectManually, setCanConnectManually] = useState(false);
  const [guide, setGuide] = useState(false);

  useEffect(() => {
    let live = true;
    const update = (next: WhatsAppNumberDto[]) => {
      if (!live) return;
      setNumbers(next);
      setCanConnectManually(manualConnect);
      setGuide(moveGuide);
      setLoading(false);
    };
    listeners.add(update);
    void load(false).then(update);
    return () => {
      live = false;
      listeners.delete(update);
    };
  }, []);

  const reload = useCallback(() => load(true), []);
  return { numbers, loading, reload, manualConnect: canConnectManually, moveGuide: guide };
}

/** A number's label: its display name, else "Number <phone_number_id>". */
export function numberLabel(
  n: Pick<WhatsAppNumberDto, 'display_name' | 'phone_number_id'>,
  t: (key: 'unnamedNumber', values: { phoneNumberId: string }) => string
): string {
  return n.display_name?.trim() || t('unnamedNumber', { phoneNumberId: n.phone_number_id });
}
