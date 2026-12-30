import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Notification } from '@/types';
import { dayOf, FILTERS, matchesFilter, notificationHref, TYPE_ICON, TYPE_TONE } from './notification-meta';

const note = (over: Partial<Notification>): Notification =>
  ({ id: 'n1', type: 'mention', title: 'x', read_at: null, link: null, conversation_id: null, created_at: new Date().toISOString(), ...over }) as Notification;

describe('notification filters', () => {
  it('sorts each kind into one chip, and All and Unread cover the rest', () => {
    const kind = (type: string) => FILTERS.filter((f) => f !== 'all' && f !== 'unread' && matchesFilter(note({ type: type as Notification['type'] }), f));
    expect(kind('conversation_assigned')).toEqual(['chats']);
    expect(kind('assigned_message')).toEqual(['chats']);
    expect(kind('new_message_any')).toEqual(['chats']);
    expect(kind('new_lead')).toEqual(['chats']);
    expect(kind('hot_lead')).toEqual(['chats']);
    expect(kind('mention')).toEqual(['chats']);
    expect(kind('sla_breach')).toEqual(['chats']);
    expect(kind('appointment_booked')).toEqual(['bookings']);
    expect(kind('appointment_no_show')).toEqual(['bookings']);
    expect(kind('payment_received')).toEqual(['payments']);
    expect(kind('billing')).toEqual(['payments']);
    expect(kind('payment_exception')).toEqual(['payments']);
    expect(kind('whatsapp_number_health')).toEqual(['alerts']);
    expect(kind('template_rejected')).toEqual(['alerts']);
    expect(kind('webhook_disabled')).toEqual(['alerts']);
    expect(matchesFilter(note({ type: 'billing' }), 'all')).toBe(true);
    expect(matchesFilter(note({ read_at: undefined }), 'unread')).toBe(true);
    expect(matchesFilter(note({ read_at: new Date().toISOString() }), 'unread')).toBe(false);
  });
});

describe('dayOf', () => {
  afterEach(() => vi.useRealTimers());

  it('groups by the local calendar day: today, yesterday, earlier', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 6, 10, 0, 0));
    expect(dayOf(new Date(2026, 11, 6, 0, 0, 0).toISOString())).toBe('today');
    expect(dayOf(new Date(2026, 11, 5, 23, 59, 0).toISOString())).toBe('yesterday');
    expect(dayOf(new Date(2026, 11, 5, 0, 0, 0).toISOString())).toBe('yesterday');
    expect(dayOf(new Date(2026, 11, 4, 23, 59, 0).toISOString())).toBe('earlier');
  });
});

describe('notificationHref', () => {
  it('uses a same-origin server link first, never an outside one', () => {
    expect(notificationHref(note({ link: '/broadcasts/9' }))).toBe('/broadcasts/9');
    expect(notificationHref(note({ link: 'https://evil.example/x', conversation_id: 'c1' }))).toBe('/inbox?c=c1');
    expect(notificationHref(note({ link: '//evil.example/x' }))).toBeNull();
  });

  it('falls back to the conversation, the channel settings or the schedule', () => {
    expect(notificationHref(note({ conversation_id: 'c1' }))).toBe('/inbox?c=c1');
    expect(notificationHref(note({ type: 'hot_lead', conversation_id: 'c1' }))).toBe('/inbox?c=c1');
    expect(TYPE_ICON.hot_lead && TYPE_TONE.hot_lead).toBeTruthy();
    expect(notificationHref(note({ type: 'whatsapp_number_health' }))).toBe('/settings?tab=whatsapp');
    expect(notificationHref(note({ type: 'instagram_account_health' }))).toBe('/settings?tab=instagram');
    expect(notificationHref(note({ type: 'instagram_post_failed' }))).toBe('/instagram/posts');
    expect(notificationHref(note({ type: 'instagram_post_failed', link: '/instagram/posts?post=1' }))).toBe('/instagram/posts?post=1');
    expect(notificationHref(note({ type: 'appointment_cancelled' }))).toBe('/appointments');
    expect(notificationHref(note({ type: 'billing' }))).toBeNull();
  });
});
