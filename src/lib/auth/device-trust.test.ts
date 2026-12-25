import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ getAuthPrisma: vi.fn() }));
import { hashToken } from './csrf';
import { decideDevice, DeviceApprovalRequiredError, signInClient, type SignInClient } from './device-trust';
import type { AuthTransaction } from './service';

const TOKEN = 'd'.repeat(43);
const client: SignInClient = { userAgent: 'UA', ip: '203.0.113.9', country: 'IN', deviceToken: TOKEN };
type Device = { id: string; approved_at: Date | null; alert_claimed_at: Date | null; blocked_at: Date | null };
const device = (over: Partial<Device> = {}): Device => ({ id: 'dev', approved_at: null, alert_claimed_at: null, blocked_at: null, ...over });

/** decideDevice against a fake transaction; returns its answer and the statements that write. */
async function decide(state: { device?: Device; approval?: boolean; fresh?: boolean }, who = client) {
  const writes: { sql: string; values: unknown[] }[] = [];
  const tx = {
    $queryRaw: async (s: TemplateStringsArray, ...values: unknown[]) => {
      const sql = s.join('?');
      if (sql.includes('account_security_settings')) return state.approval === undefined ? [] : [{ approve_new_devices: state.approval }];
      if (sql.includes('INSERT INTO auth_known_devices')) { writes.push({ sql, values }); return [{ id: 'dev' }]; }
      if (sql.includes('FROM auth_users')) return state.fresh ? [{ id: 'u' }] : [];
      return state.device ? [state.device] : [];
    },
    $executeRaw: async (s: TemplateStringsArray, ...values: unknown[]) => { writes.push({ sql: s.join('?'), values }); return 1; },
  } as unknown as AuthTransaction;
  return { result: await decideDevice(tx, { userId: 'u', accountId: 'a', client: who }).catch((error: unknown) => error), writes };
}

beforeEach(() => vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', 'true'));
afterEach(() => vi.unstubAllEnvs());

describe('signInClient', () => {
  const request = (cookie: string) => new Request('https://crm.test/', { headers: { cookie, 'user-agent': 'UA', 'x-real-ip': '203.0.113.9', 'x-geo': 'in' } });
  it('reads the browser, and treats a malformed device cookie as absent', () => {
    vi.stubEnv('GEO_COUNTRY_HEADER', 'x-geo');
    expect(signInClient(request(`bnx_device=${TOKEN}`))).toEqual(client);
    for (const bad of ['', 'bnx_device=short', `bnx_device=${TOKEN}x`, `bnx_device=${'%27'.repeat(43)}`])
      expect(signInClient(request(bad))?.deviceToken).toBeNull();
  });
  it('is undefined while the switch is off', () => {
    vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', '1');
    expect(signInClient(request(`bnx_device=${TOKEN}`))).toBeUndefined();
  });
});

describe('decideDevice', () => {
  it('a known device only marks activity; an alert nobody sent yet is still owed', async () => {
    for (const [state, alert] of [
      [{ device: device({ approved_at: new Date() }), approval: true }, false],
      [{ device: device({ approved_at: new Date() }) }, false],
      [{ device: device({ alert_claimed_at: new Date() }), approval: false }, false],
      [{ device: device() }, true],
    ] as const) {
      const { result, writes } = await decide(state);
      expect(result).toEqual({ deviceId: 'dev', deviceToken: TOKEN, alert });
      expect(writes).toHaveLength(1);
      expect(writes[0].sql).toContain('UPDATE auth_known_devices SET last_seen_at');
    }
  });
  it('a new or blocked device is recorded by its hash and alerts', async () => {
    for (const state of [{}, { device: device({ blocked_at: new Date() }) }]) {
      const { result, writes } = await decide(state);
      expect(result).toMatchObject({ deviceToken: TOKEN, alert: true });
      expect(writes[0].values).toEqual(['u', hashToken(TOKEN), 'UA', null]);
    }
    const minted = (await decide({}, { ...client, deviceToken: null })).result as { deviceToken: string };
    expect(minted.deviceToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it('the first sign-in right after signing up is not news', async () => {
    const { result, writes } = await decide({ fresh: true });
    expect(result).toMatchObject({ alert: false });
    expect(writes[0].values[3]).toBeInstanceOf(Date);
    // A blocked device never takes that path.
    expect((await decide({ fresh: true, device: device({ blocked_at: new Date() }) })).result).toMatchObject({ alert: true });
  });
  it('with approval on, anything but an approved device is refused and nothing is written', async () => {
    for (const state of [{}, { fresh: true }, { device: device() }, { device: device({ alert_claimed_at: new Date() }) },
      { device: device({ approved_at: new Date(), blocked_at: new Date() }) }]) {
      const { result, writes } = await decide({ ...state, approval: true });
      expect(result).toBeInstanceOf(DeviceApprovalRequiredError);
      expect(result).toMatchObject({ status: 403, code: 'device_approval_required', deviceToken: TOKEN });
      expect(writes).toEqual([]);
    }
  });
});
