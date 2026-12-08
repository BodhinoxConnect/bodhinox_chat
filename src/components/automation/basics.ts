/**
 * Automation › Basic: which existing automation answers each always-on reply.
 * Pure: no React and no I/O. A basic backed by a trigger (WhatsApp's default
 * reply, welcome and off-hours) is a flow or rule on that channel with that
 * trigger: a live one first, else the newest. Archived ones do not count.
 */

import type { Channel } from '@/types';
import { triggerKeys, type AutomationItem } from './automation-items';

/** WhatsApp's always-on replies, in the order the Basic tab lists them. */
export const WHATSAPP_BASICS = ['defaultReply', 'iceBreakers', 'optOut', 'welcome', 'offHours'] as const;
export type WhatsAppBasic = (typeof WHATSAPP_BASICS)[number];

/** The trigger behind each automation-backed basic (a flow trigger; a rule with the same type counts too). */
export const BASIC_TRIGGER = {
  defaultReply: 'default_reply',
  welcome: 'first_inbound_message',
  offHours: 'outside_hours',
} as const satisfies Partial<Record<WhatsAppBasic, string>>;
export type TriggerBasic = keyof typeof BASIC_TRIGGER;

export function isTriggerBasic(key: WhatsAppBasic): key is TriggerBasic {
  return Object.hasOwn(BASIC_TRIGGER, key);
}

/** The automation that answers a basic on a channel: a live one first, then the most recently changed. */
export function basicItem(items: readonly AutomationItem[], trigger: string, channel: Channel): AutomationItem | null {
  const matching = items.filter((item) => item.status !== 'archived' && item.kind !== 'sequence'
    && (item.channel === channel || item.channel === 'any') && triggerKeys(item).includes(trigger));
  const newest = [...matching].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return newest.find((item) => item.status === 'active') ?? newest[0] ?? null;
}
