import { describe, expect, it } from 'vitest';
import { assessQuality, readQualitySample, type QualitySample } from './quality';

const s = (extra: Partial<QualitySample> = {}): QualitySample => ({
  packetsLost: 0, packetsReceived: 100, jitter: 0.005, roundTripTime: 0.05, iceState: 'connected', ...extra,
});

describe('assessQuality', () => {
  it('is good for the first sample and for clean samples', () => {
    expect(assessQuality(null, s())).toBe('good');
    expect(assessQuality(s(), s({ packetsLost: 2, packetsReceived: 200 }))).toBe('good');
  });

  it('is weak on loss over the window, jitter, round trip or a disconnected ICE state', () => {
    expect(assessQuality(s(), s({ packetsLost: 10, packetsReceived: 190 }))).toBe('weak');
    expect(assessQuality(null, s({ jitter: 0.05 }))).toBe('weak');
    expect(assessQuality(null, s({ roundTripTime: 0.6 }))).toBe('weak');
    expect(assessQuality(null, s({ iceState: 'disconnected' }))).toBe('weak');
  });

  it('only counts loss inside the window, not since the start of the call', () => {
    expect(assessQuality(s({ packetsLost: 50, packetsReceived: 100 }), s({ packetsLost: 50, packetsReceived: 200 }))).toBe('good');
  });
});

describe('readQualitySample', () => {
  it('reads inbound audio and the selected candidate pair', () => {
    const stats = [
      { type: 'inbound-rtp', kind: 'audio', packetsLost: 3, packetsReceived: 97, jitter: 0.01 },
      { type: 'inbound-rtp', kind: 'video', packetsLost: 99, packetsReceived: 1, jitter: 1 },
      { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: 0.12 },
      { type: 'candidate-pair', state: 'failed', nominated: false, currentRoundTripTime: 9 },
    ];
    const report = { forEach: (fn: (value: unknown) => void) => stats.forEach(fn) } as unknown as RTCStatsReport;
    expect(readQualitySample(report, 'connected')).toEqual({ packetsLost: 3, packetsReceived: 97, jitter: 0.01, roundTripTime: 0.12, iceState: 'connected' });
  });
});
