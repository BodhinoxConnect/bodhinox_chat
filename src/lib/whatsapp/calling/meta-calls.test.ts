import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '../meta-api';
import { WHATSAPP_GRAPH_BASE } from '../graph-version';
import { callAction, getCallSettings, metaOutcome, updateCallSettings } from './meta-calls';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
afterEach(() => fetchMock.mockReset());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const args = { phoneNumberId: '106540352242922', accessToken: 'TOKEN' };

describe('meta-calls', () => {
  it('reads call settings with allow-listed fields only', async () => {
    fetchMock.mockResolvedValueOnce(json({
      calling: {
        status: 'ENABLED', call_icon_visibility: 'DEFAULT',
        sip: { status: 'ENABLED', servers: [{ hostname: 'sip.example.com', sip_user_password: 'hunter2' }] },
        restrictions: { restrictions_list: [{ type: 'RESTRICTED_BIZ_INITIATED_CALLING', expiration: 1801000000 }] },
      },
    }));
    const out = await getCallSettings(args);
    expect(out).toEqual({ status: 'ENABLED', sipEnabled: true, restrictions: [{ type: 'RESTRICTED_BIZ_INITIATED_CALLING', expiration: 1801000000 }] });
    expect(JSON.stringify(out)).not.toContain('hunter2');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${WHATSAPP_GRAPH_BASE}/106540352242922/settings`);
    expect(String(url)).not.toContain('include_sip_credentials');
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.headers).toEqual({ Authorization: 'Bearer TOKEN' });
  });

  it('treats an unknown status as null', async () => {
    fetchMock.mockResolvedValueOnce(json({ calling: { status: 'MAYBE' } }));
    expect((await getCallSettings(args)).status).toBeNull();
  });

  it('posts the calling status', async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true }));
    await updateCallSettings({ ...args, status: 'DISABLED' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${WHATSAPP_GRAPH_BASE}/106540352242922/settings`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ calling: { status: 'DISABLED' } });
  });

  it('posts call actions, with the SDP answer only on (pre_)accept', async () => {
    fetchMock.mockResolvedValue(json({ success: true }));
    await callAction({ ...args, callId: 'wacid.A', action: 'accept', sdpAnswer: 'v=0' });
    await callAction({ ...args, callId: 'wacid.A', action: 'terminate', sdpAnswer: 'v=0' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${WHATSAPP_GRAPH_BASE}/106540352242922/calls`);
    expect(JSON.parse(init.body)).toEqual({ messaging_product: 'whatsapp', call_id: 'wacid.A', action: 'accept', session: { sdp_type: 'answer', sdp: 'v=0' } });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ messaging_product: 'whatsapp', call_id: 'wacid.A', action: 'terminate' });
  });

  it('classifies failures: 4xx refused, everything else uncertain', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'nope', code: 138015 } }, 400));
    const refused = await updateCallSettings({ ...args, status: 'ENABLED' }).catch((e) => e);
    expect(refused).toBeInstanceOf(MetaApiError);
    expect(metaOutcome(refused)).toBe('refused');

    fetchMock.mockResolvedValueOnce(json({ error: { message: 'down', code: 1 } }, 503));
    expect(metaOutcome(await updateCallSettings({ ...args, status: 'ENABLED' }).catch((e) => e))).toBe('uncertain');

    fetchMock.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    expect(metaOutcome(await updateCallSettings({ ...args, status: 'ENABLED' }).catch((e) => e))).toBe('uncertain');

    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(metaOutcome(await callAction({ ...args, callId: 'wacid.A', action: 'reject' }).catch((e) => e))).toBe('uncertain');
    expect(metaOutcome(new Error('x'))).toBe('uncertain');
  });
});
