'use client';

// A02 (201): whether the member may still hear the voice note that plays (voice-player.tsx).
import { useEffect } from 'react';
import { createClient } from '@/lib/data/client';
import type { VoicePlayer, VoiceRow } from './voice-player';

/** The read leaves out what is hidden from the member or in a chat they no longer see. A lost connection says nothing. */
export const readVoiceRow = async (id: string): Promise<VoiceRow> => {
  const { data, error } = await createClient()
    .from('messages')
    .select('id,hidden_at,deleted_by_customer_at,deleted_in_phone_app_at,media_url')
    .eq('id', id)
    .maybeSingle();
  // Signed out, removed from the workspace, or no access to chats any more.
  if (error?.code === 'UNAUTHENTICATED' || error?.code === 'FORBIDDEN') return null;
  return error ? undefined : (data as VoiceRow);
};

/**
 * What no event tells: an erased chat, access taken away, an event missed while offline. Asked at every resync (every 30
 * seconds while live updates run) and as soon as live updates end: for a removed member or a revoked session no resync follows.
 */
export function useVoiceAccess(player: VoicePlayer | null, resyncToken: number, live: boolean) {
  useEffect(() => {
    void player?.check(readVoiceRow);
  }, [player, resyncToken]);
  useEffect(() => {
    if (!live) void player?.check(readVoiceRow);
  }, [player, live]);
}
