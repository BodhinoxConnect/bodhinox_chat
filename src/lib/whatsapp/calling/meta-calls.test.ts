import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '../meta-api';
import { WHATSAPP_GRAPH_BASE } from '../graph-version';
import {
  callAction, getCallPermission, getCallSettings, initiateCall, metaOutcome, sendCallPermissionRequest, sendCallPermissionTemplate, updateCallSettings,
} from './meta-calls';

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

describe('calling the customer (v2.0-c)', () => {
  const phone = { target: '919800000001', isPhone: true };
  const bsuid = { target: 'IN.1234567890', isPhone: false };
  const body = (n = 0) => JSON.parse(fetchMock.mock.calls[n][1].body);

  it('places a call and returns only its id', async () => {
    fetchMock.mockImplementation(async () => json({ messaging_product: 'whatsapp', calls: [{ id: 'wacid.OUT', extra: 'x' }] }));
    expect(await initiateCall({ ...args, to: phone, sdpOffer: 'v=0', opaque: 'our-id' })).toEqual({ callId: 'wacid.OUT' });
    expect(fetchMock.mock.calls[0][0]).toBe(`${WHATSAPP_GRAPH_BASE}/106540352242922/calls`);
    expect(body()).toEqual({
      messaging_product: 'whatsapp', to: '919800000001', action: 'connect', session: { sdp_type: 'offer', sdp: 'v=0' }, biz_opaque_callback_data: 'our-id',
    });
    await initiateCall({ ...args, to: bsuid, sdpOffer: 'v=0', opaque: 'our-id' });
    expect(body(1)).toMatchObject({ recipient: 'IN.1234567890' });
    expect(body(1)).not.toHaveProperty('to');
  });

  it('a 2xx without a call id is an unclear outcome, not a refusal', async () => {
    fetchMock.mockResolvedValueOnce(json({ calls: [{}] }));
    const error = await initiateCall({ ...args, to: phone, sdpOffer: 'v=0', opaque: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(MetaApiError);
    expect(metaOutcome(error)).not.toBe('refused');
  });

  it('asks for permission with a message or a template', async () => {
    fetchMock.mockImplementation(async () => json({ messages: [{ id: 'wamid.1' }] }));
    expect(await sendCallPermissionRequest({ ...args, to: phone, bodyText: 'May we call?' })).toEqual({ messageId: 'wamid.1' });
    await sendCallPermissionTemplate({ ...args, to: bsuid, name: 'call_me', language: 'en_US' });
    expect(body()).toEqual({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: '919800000001', type: 'interactive',
      interactive: { type: 'call_permission_request', action: { name: 'call_permission_request' }, body: { text: 'May we call?' } },
    });
    expect(body(1)).toEqual({
      messaging_product: 'whatsapp', recipient: 'IN.1234567890', type: 'template', template: { name: 'call_me', language: { code: 'en_US' } },
    });
  });

  it('reads the permission state, and fails on one it does not know', async () => {
    fetchMock.mockResolvedValueOnce(json({ permission: { status: 'temporary', expiration: 1801000000 }, actions: [{ action_name: 'x' }] }));
    expect(await getCallPermission({ ...args, to: phone })).toEqual({ status: 'temporary', expiration: new Date(1801000000 * 1000) });
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${WHATSAPP_GRAPH_BASE}/106540352242922/call_permissions?user_wa_id=919800000001`);
    fetchMock.mockResolvedValueOnce(json({ permission: { status: 'permanent' } }));
    expect(await getCallPermission({ ...args, to: bsuid })).toEqual({ status: 'permanent', expiration: null });
    expect(String(fetchMock.mock.calls[1][0])).toContain('?recipient=IN.1234567890');
    fetchMock.mockResolvedValueOnce(json({ permission: { status: 'maybe' } }));
    await expect(getCallPermission({ ...args, to: phone })).rejects.toThrow('no permission status');
  });
});
