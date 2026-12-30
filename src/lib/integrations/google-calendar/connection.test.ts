import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signSheetsState } from '@/lib/integrations/google-sheets/connection';
import { CALENDAR_STATE_TTL_MS, finishCalendarConnect, readCalendarState, signCalendarState, startCalendarConnect, type CalendarActor } from './connection';
import { decide } from './sync';

const actor: CalendarActor = { accountId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222', role: 'agent' };
const state = { nonce: 'n'.repeat(32), accountId: actor.accountId, userId: actor.userId, expiresAt: 5_000, verifier: 'v'.repeat(64) };

beforeEach(() => {
  vi.stubEnv('GOOGLE_CALENDAR_ENABLED', 'true');
  vi.stubEnv('GOOGLE_CALENDAR_CLIENT_ID', 'id');
  vi.stubEnv('GOOGLE_CALENDAR_CLIENT_SECRET', 'client-s');
  vi.stubEnv('APP_URL', 'https://app.test');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('calendar sign-in state', () => {
  it('round-trips, and refuses a changed, foreign or Google Sheets cookie', () => {
    const cookie = signCalendarState('s', state);
    expect(readCalendarState('s', cookie)).toEqual(state);
    for (const bad of [null, '', 'a.b', `${cookie}x`, `x${cookie}`, `${cookie}.z`, signSheetsState('s', state)]) expect(readCalendarState('s', bad)).toBeNull();
    expect(readCalendarState('other', cookie)).toBeNull();
  });

  it('asks Google for lasting access with PKCE, and never puts the verifier in the address', () => {
    const { authorizeUrl, cookie } = startCalendarConnect(actor);
    const url = new URL(authorizeUrl);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256',
      redirect_uri: 'https://app.test/api/integrations/google-calendar/callback' });
    expect(url.searchParams.get('scope')).toContain('calendar.freebusy');
    const stored = readCalendarState('client-s', cookie)!;
    expect(stored.nonce).toBe(url.searchParams.get('state'));
    expect(authorizeUrl).not.toContain(stored.verifier);
    expect(stored.expiresAt - Date.now()).toBeLessThanOrEqual(CALENDAR_STATE_TTL_MS);
  });

  it('refuses an expired, foreign or mismatched answer before calling Google', async () => {
    const fetcher = vi.fn();
    const fresh = { ...state, expiresAt: Date.now() + 60_000 };
    const cookie = (s: typeof state) => signCalendarState('client-s', s);
    for (const [who, input] of [
      [actor, { code: 'c', state: state.nonce, cookie: cookie(state) }],
      [actor, { code: 'c', state: 'other', cookie: cookie(fresh) }],
      [actor, { code: 'bad code', state: state.nonce, cookie: cookie(fresh) }],
      [{ ...actor, userId: actor.accountId }, { code: 'c', state: state.nonce, cookie: cookie(fresh) }],
      [{ ...actor, accountId: actor.userId }, { code: 'c', state: state.nonce, cookie: cookie(fresh) }],
    ] as const) await expect(finishCalendarConnect(who, input, fetcher)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('what a sync does', () => {
  const at = new Date('2027-01-04T05:30:00Z'), end = new Date('2027-01-04T06:00:00Z');
  const base: Parameters<typeof decide>[0] = { id: 'a', status: 'confirmed', version: 1, start_at: at, end_at: end, timezone: 'UTC', staff_id: 's', service_name: 'x',
    source: 'staff', contact_id: 'c', connection_id: 'c1', connection_status: 'active', link_connection_id: null, link_usable: false, event_id: null,
    generation: null, sync_state: null, synced_start_at: null, synced_end_at: null, busy_unchecked_at: null, warned_version: null,
    meet: false, meeting_url: null, meet_url: null, meet_state: null, meet_attempt: null, meet_error_code: null };
  const linked = { ...base, link_connection_id: 'c1', link_usable: true, event_id: 'e0', generation: 0, sync_state: 'active' as const, synced_start_at: at, synced_end_at: end };

  it('creates, patches, deletes or leaves alone', () => {
    expect(decide(base)).toMatchObject({ kind: 'create', generation: 0, verify: false });
    expect(decide(linked)).toEqual({ kind: 'none' });
    expect(decide({ ...linked, start_at: end })).toMatchObject({ kind: 'patch', generation: 0 });
    expect(decide({ ...linked, sync_state: 'error' })).toMatchObject({ kind: 'patch' });
    expect(decide({ ...linked, sync_state: 'pending', synced_start_at: null })).toMatchObject({ kind: 'create', generation: 0, verify: true });
    expect(decide({ ...linked, sync_state: 'deleted' })).toMatchObject({ kind: 'create', generation: 1 });
    expect(decide({ ...linked, status: 'cancelled' })).toEqual({ kind: 'delete', connectionId: 'c1', eventId: 'e0' });
    expect(decide({ ...linked, connection_id: 'c2' })).toMatchObject({ kind: 'delete', connectionId: 'c1' });
    expect(decide({ ...linked, connection_id: null, connection_status: null })).toMatchObject({ kind: 'delete' });
  });

  it('looks for the left event of a cancelled appointment only right after connecting', () => {
    const cancelled = { ...base, status: 'cancelled' as const };
    expect(decide(cancelled)).toEqual({ kind: 'none' });
    expect(decide(cancelled, true)).toEqual({ kind: 'sweep', connectionId: 'c1', generation: 0 });
    expect(decide({ ...linked, status: 'cancelled' }, true)).toMatchObject({ kind: 'delete' });
    for (const over of [{ connection_status: 'error' as const }, { connection_id: null }, { source: 'calendly' as const }])
      expect(decide({ ...cancelled, ...over }, true)).toEqual({ kind: 'none' });
    expect(decide(base, true)).toMatchObject({ kind: 'create' });
  });

  it('keeps the event of an attended or missed appointment, and never writes one for a hold or an outside booking', () => {
    for (const status of ['completed', 'no_show'] as const) expect(decide({ ...linked, status, start_at: end })).toEqual({ kind: 'none' });
    for (const over of [{ status: 'held' as const }, { staff_id: null }, { source: 'calendly' as const }, { source: 'zoho_bookings' as const },
      { connection_status: 'error' as const }, { connection_id: null }]) expect(decide({ ...base, ...over })).toEqual({ kind: 'none' });
  });

  it('calls nothing on a calendar whose access was withdrawn', () => {
    const lost = { ...linked, link_usable: false, connection_status: 'error' as const };
    expect(decide(lost)).toEqual({ kind: 'drop', state: 'error' });
    expect(decide({ ...lost, status: 'cancelled' })).toEqual({ kind: 'drop', state: 'deleted' });
    expect(decide({ ...lost, connection_id: 'c2', connection_status: 'active' })).toEqual({ kind: 'drop', state: 'deleted' });
  });
});
