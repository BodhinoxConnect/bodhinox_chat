/**
 * The workspace's ticket settings (v2.2-e): the message a customer may get when their ticket is solved. Off by default, and
 * the text is always the admin's own (the page only suggests one); the server never makes up customer text.
 */
import { AppointmentFieldError } from '@/lib/appointments/config';
import { AppointmentError } from '@/lib/appointments/types';
import type { TenantTransaction } from '@/lib/db/tenant';
import { MAX_SOLVED_MESSAGE, SOLVED_MESSAGE_PLACEHOLDER, type TicketSettingsDto } from './types';

export async function getTicketSettings(tx: TenantTransaction, accountId: string): Promise<TicketSettingsDto> {
  const [row] = await tx.$queryRaw<TicketSettingsDto[]>`SELECT solved_message_enabled, solved_message_text
    FROM ticket_settings WHERE account_id=${accountId}::uuid`;
  return row ?? { solved_message_enabled: false, solved_message_text: null };
}

/** { solved_message_enabled, solved_message_text }: the whole setting. Turning it on needs a text. */
export function parseTicketSettings(raw: unknown): TicketSettingsDto {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppointmentError('invalid');
  const b = raw as Record<string, unknown>;
  if (typeof b.solved_message_enabled !== 'boolean') throw new AppointmentFieldError('solved_message_enabled');
  const given = b.solved_message_text ?? null;
  if (given !== null && typeof given !== 'string') throw new AppointmentFieldError('solved_message_text');
  const text = given?.trim() || null;
  if (text && text.length > MAX_SOLVED_MESSAGE) throw new AppointmentFieldError('solved_message_text');
  if (b.solved_message_enabled && !text) throw new AppointmentFieldError('solved_message_text');
  return { solved_message_enabled: b.solved_message_enabled, solved_message_text: text };
}

export async function saveTicketSettings(tx: TenantTransaction, accountId: string, userId: string, raw: unknown): Promise<TicketSettingsDto> {
  const next = parseTicketSettings(raw);
  const [row] = await tx.$queryRaw<TicketSettingsDto[]>`INSERT INTO ticket_settings(account_id,solved_message_enabled,solved_message_text,updated_by)
    VALUES(${accountId}::uuid,${next.solved_message_enabled},${next.solved_message_text},${userId}::uuid)
    ON CONFLICT (account_id) DO UPDATE SET solved_message_enabled=EXCLUDED.solved_message_enabled, solved_message_text=EXCLUDED.solved_message_text,
      updated_by=EXCLUDED.updated_by, updated_at=now()
    RETURNING solved_message_enabled, solved_message_text`;
  return row;
}

/** The text as sent: every {{ticket_number}} is the ticket's number, everything else stays as written. */
export function renderSolvedMessage(text: string, number: number): string {
  return text.split(SOLVED_MESSAGE_PLACEHOLDER).join(String(number));
}
