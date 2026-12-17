import { describe, expect, it } from 'vitest';
import { CALL_ID, parseCallsChange } from './parse';

// Shapes from Meta's Calling API webhook reference (connect, terminate, call statuses). Capture real payloads on a
// sandbox number before switching calling on in production and compare them with these fixtures.
const metadata = { display_phone_number: '15550001111', phone_number_id: '106540352242922' };
const contacts = [{ profile: { name: 'Asha' }, wa_id: '919800000001' }];
const SDP = 'v=0\r\no=- 7669997803033704573 2 IN IP4 127.0.0.1\r\ns=-\r\n';

const connect = (call: Record<string, unknown> = {}) => ({
  messaging_product: 'whatsapp', metadata, contacts,
  calls: [{
    id: 'wacid.HBgLMTIxNTU1MDAwMTEVAgARGCAyQkE3', to: '15550001111', from: '919800000001', event: 'connect',
    timestamp: '1801000000', direction: 'USER_INITIATED', session: { sdp_type: 'offer', sdp: SDP }, ...call,
  }],
});
const terminate = (call: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  messaging_product: 'whatsapp', metadata, contacts,
  calls: [{
    id: 'wacid.HBgLMTIxNTU1MDAwMTEVAgARGCAyQkE3', to: '15550001111', from: '919800000001', event: 'terminate',
    direction: 'USER_INITIATED', biz_opaque_callback_data: 'secret-ish text', timestamp: '1801000060', status: 'Completed',
    start_time: '1801000010', end_time: '1801000060', duration: 50, ...call,
  }],
  ...extra,
});

describe('parseCallsChange', () => {
  it('parses a documented connect event', () => {
    const out = parseCallsChange(connect());
    expect(out.phoneNumberId).toBe('106540352242922');
    expect(out.skipped).toBe(0);
    expect(out.calls).toEqual([{
      id: 'wacid.HBgLMTIxNTU1MDAwMTEVAgARGCAyQkE3', event: 'connect', at: new Date(1801000000 * 1000), direction: 'inbound',
      identity: { phone: '919800000001', waUserId: null, waParentUserId: null, waUsername: null, name: 'Asha' },
      sdpOffer: SDP, metaStatus: null, startTime: null, endTime: null, durationSeconds: null, errorCode: null,
    }]);
  });

  it('parses a documented terminate event, upper-casing the status', () => {
    const [call] = parseCallsChange(terminate()).calls;
    expect(call).toMatchObject({
      event: 'terminate', metaStatus: 'COMPLETED', startTime: new Date(1801000010 * 1000), endTime: new Date(1801000060 * 1000),
      durationSeconds: 50, sdpOffer: null,
    });
    expect(JSON.stringify(call)).not.toContain('secret-ish');
  });

  it('infers inbound for a connect with an offer and no direction, and for a terminate with none', () => {
    expect(parseCallsChange(connect({ direction: undefined })).calls).toHaveLength(1);
    expect(parseCallsChange(terminate({ direction: undefined })).calls).toHaveLength(1);
    expect(parseCallsChange(connect({ direction: undefined, session: undefined })).skipped).toBe(1);
  });

  it('counts business-initiated calls without parsing them', () => {
    const out = parseCallsChange(connect({ direction: 'BUSINESS_INITIATED' }));
    expect(out.calls).toEqual([]);
    expect(out.outbound).toBe(1);
  });

  it('accepts a BSUID-only caller', () => {
    const out = parseCallsChange({ ...connect({ from: undefined, from_user_id: 'US.13491208655302741918' }), contacts: [{ user_id: 'US.13491208655302741918', profile: { name: 'Ravi' } }] });
    expect(out.calls[0].identity).toMatchObject({ phone: '', waUserId: 'US.13491208655302741918', name: 'Ravi' });
  });

  it('drops an oversize or non-string SDP but keeps the call', () => {
    expect(parseCallsChange(connect({ session: { sdp_type: 'offer', sdp: 'x'.repeat(20_001) } })).calls[0].sdpOffer).toBeNull();
    expect(parseCallsChange(connect({ session: { sdp_type: 'offer', sdp: { v: 0 } } })).calls[0].sdpOffer).toBeNull();
    expect(parseCallsChange(connect({ session: { sdp_type: 'answer', sdp: SDP } })).calls[0]?.sdpOffer ?? null).toBeNull();
  });

  it('skips a bad id or a bad timestamp', () => {
    expect(parseCallsChange(connect({ id: 'bad id with spaces' })).skipped).toBe(1);
    expect(parseCallsChange(connect({ id: 'x'.repeat(201) })).skipped).toBe(1);
    expect(parseCallsChange(connect({ timestamp: 'yesterday' })).skipped).toBe(1);
    expect(parseCallsChange(connect({ timestamp: '12' })).skipped).toBe(1);
    expect(parseCallsChange(connect({ event: 'ring' })).skipped).toBe(1);
  });

  it('reads only the integer error code', () => {
    const out = parseCallsChange(terminate({ status: 'Failed' }, { errors: [{ code: 138006, message: 'Customer text?', error_data: { details: 'more' } }] }));
    expect(out.errorCode).toBe(138006);
    expect(out.calls[0]).toMatchObject({ metaStatus: 'FAILED', errorCode: 138006 });
    expect(JSON.stringify(out)).not.toMatch(/Customer text|more/);
    expect(parseCallsChange(terminate({}, { errors: [{ code: '138006' }] })).errorCode).toBeNull();
  });

  it('parses call statuses RINGING, ACCEPTED and REJECTED only', () => {
    const out = parseCallsChange({
      metadata,
      statuses: [
        { id: 'wacid.A', type: 'call', status: 'RINGING', timestamp: '1801000001', recipient_id: '919800000001' },
        { id: 'wacid.A', type: 'call', status: 'accepted', timestamp: '1801000002' },
        { id: 'wacid.A', type: 'call', status: 'REJECTED', timestamp: '1801000003' },
        { id: 'wacid.A', type: 'call', status: 'DELIVERED', timestamp: '1801000004' },
        { id: 'wacid.A', status: 'ACCEPTED' },
      ],
    });
    expect(out.statuses.map((s) => s.status)).toEqual(['RINGING', 'ACCEPTED', 'REJECTED']);
    expect(out.skipped).toBe(2);
  });

  it('keeps no profile text beyond the identity fields', () => {
    const out = parseCallsChange({ ...connect(), contacts: [{ wa_id: '919800000001', profile: { name: 'Asha', about: 'private bio' } }] });
    expect(JSON.stringify(out)).not.toContain('private bio');
  });

  it('tolerates junk', () => {
    expect(parseCallsChange(null)).toMatchObject({ calls: [], statuses: [], skipped: 0 });
    expect(parseCallsChange({ calls: 'x', statuses: {} })).toMatchObject({ calls: [], statuses: [] });
  });
});

describe('business-initiated calls with outbound calling on (v2.0-c)', () => {
  const OPAQUE = '0B4C3A52-1111-4111-8111-0123456789AB';
  const ours = (extra: Record<string, unknown> = {}) => connect({
    direction: 'BUSINESS_INITIATED', session: { sdp_type: 'answer', sdp: SDP }, biz_opaque_callback_data: OPAQUE, ...extra,
  });

  it('reads the SDP answer and our id, and no caller identity', () => {
    const out = parseCallsChange(ours(), { outbound: true });
    expect(out.outbound).toBe(0);
    expect(out.calls).toHaveLength(1);
    expect(out.calls[0]).toMatchObject({ direction: 'outbound', event: 'connect', sdpOffer: null, sdpAnswer: SDP, opaque: OPAQUE.toLowerCase() });
    expect(JSON.stringify(out.calls[0].identity)).not.toMatch(/9198|Asha/);
    expect(parseCallsChange(ours())).toMatchObject({ outbound: 1, calls: [] });
  });

  it('drops an opaque value that is not a UUID, an offer, an oversized answer and a placeholder id', () => {
    const [call] = parseCallsChange(ours({ biz_opaque_callback_data: 'x', session: { sdp_type: 'offer', sdp: SDP } }), { outbound: true }).calls;
    expect(call).toMatchObject({ opaque: null, sdpAnswer: null });
    expect(parseCallsChange(ours({ session: { sdp_type: 'answer', sdp: 'v'.repeat(20_001) } }), { outbound: true }).calls[0].sdpAnswer).toBeNull();
    expect(parseCallsChange(ours({ id: `pending/${OPAQUE}` }), { outbound: true }).calls).toEqual([]);
    expect(CALL_ID.test(`pending/${OPAQUE}`)).toBe(false);
  });
});
