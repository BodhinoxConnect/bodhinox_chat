import { describe, expect, it } from 'vitest';
import { isValidSdpAnswer, isValidSdpOffer, MAX_SDP_LENGTH } from './sdp';

const answer = [
  'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', 'a=ice-ufrag:abcd', 'a=ice-pwd:0123456789abcdef0123456789',
  'a=fingerprint:sha-256 12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0',
  'a=setup:active', 'a=mid:0', 'a=sendrecv', 'a=rtpmap:111 opus/48000/2', '',
].join('\r\n');

describe('isValidSdpAnswer', () => {
  it('accepts a browser-shaped audio answer', () => {
    expect(isValidSdpAnswer(answer)).toBe(true);
  });

  it('refuses anything else', () => {
    expect(isValidSdpAnswer('')).toBe(false);
    expect(isValidSdpAnswer(answer + 'x'.repeat(MAX_SDP_LENGTH))).toBe(false);
    expect(isValidSdpAnswer(answer.replace('v=0', 'v=1'))).toBe(false);
    expect(isValidSdpAnswer(answer.replace('m=audio', 'm=video'))).toBe(false);
    expect(isValidSdpAnswer(answer.replace('a=fingerprint:', 'a=print:'))).toBe(false);
    expect(isValidSdpAnswer(42)).toBe(false);
    expect(isValidSdpAnswer(null)).toBe(false);
  });
});

describe('isValidSdpOffer', () => {
  it('accepts a browser-shaped audio offer and refuses empty, oversized and non-audio input', () => {
    const offer = answer.replace('a=setup:active', 'a=setup:actpass');
    expect(isValidSdpOffer(offer)).toBe(true);
    for (const bad of ['', offer + 'x'.repeat(MAX_SDP_LENGTH), offer.replace('m=audio', 'm=video'), undefined]) expect(isValidSdpOffer(bad)).toBe(false);
  });
});
