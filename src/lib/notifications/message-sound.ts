/**
 * v3.0-g: the sound a member hears for a new customer message while the app is open
 * (member_preferences.sound_enabled, sound_volume). Server only.
 *
 * Behind MESSAGE_SOUND_ENABLED, exactly 'true' on web. Off: the columns are never read or written, the
 * sound and default-alerts routes answer 404 and the preferences answer has no message_sound field, so
 * the browser never plays anything. A member who never chose has the sound off.
 *
 * Must not import inbox/notify.ts: the preferences route and the defaults build on this file.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';

export function messageSoundEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MESSAGE_SOUND_ENABLED === 'true';
}

export const DEFAULT_SOUND_VOLUME = 70;

export interface MessageSound {
  enabled: boolean;
  /** 0 to 100. */
  volume: number;
}

export class MessageSoundError extends Error {
  constructor() {
    super('Send the sound as on or off and a volume from 0 to 100.');
    this.name = 'MessageSoundError';
  }
}

export function isSoundVolume(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}

/** Validates a PUT body, exactly { enabled: boolean, volume: 0..100 }. Pure. */
export function parseMessageSoundInput(body: unknown): MessageSound {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2) throw new MessageSoundError();
  const { enabled, volume } = body as Record<string, unknown>;
  if (typeof enabled !== 'boolean' || !isSoundVolume(volume)) throw new MessageSoundError();
  return { enabled, volume };
}

export type SoundRow = { sound_enabled: boolean | null; sound_volume: number | null };

export function rowToSound(row?: SoundRow): MessageSound {
  return { enabled: row?.sound_enabled === true, volume: row?.sound_volume ?? DEFAULT_SOUND_VOLUME };
}

/** Stores the signed-in member's own sound (RLS own_write). */
export async function saveMessageSound(tenant: TenantContext, sound: MessageSound): Promise<MessageSound> {
  if (!tenant.userId) throw new Error('The message sound needs a member');
  const { accountId, userId } = tenant;
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<SoundRow[]>`
    INSERT INTO member_preferences(account_id,user_id,sound_enabled,sound_volume)
    VALUES(${accountId}::uuid,${userId}::uuid,${sound.enabled},${sound.volume})
    ON CONFLICT (account_id,user_id) DO UPDATE SET sound_enabled=EXCLUDED.sound_enabled, sound_volume=EXCLUDED.sound_volume
    RETURNING sound_enabled, sound_volume`);
  return rowToSound(rows[0]);
}
