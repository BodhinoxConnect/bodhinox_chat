/**
 * Call quality from WebRTC getStats() (v2.0-b, browser). Pure: the call bar samples every 2 seconds and shows
 * "Weak connection" when the last window lost more than 5 % of audio packets, jitter is above 30 ms, the
 * round trip is above 400 ms, or ICE reports 'disconnected'.
 */
export interface QualitySample {
  packetsLost: number;
  packetsReceived: number;
  jitter: number | null;
  roundTripTime: number | null;
  iceState: string;
}

export type Quality = 'good' | 'weak';

export const LOSS_LIMIT = 0.05;
export const JITTER_LIMIT_SECONDS = 0.03;
export const RTT_LIMIT_SECONDS = 0.4;

type Stat = Record<string, unknown>;
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Reads the inbound audio stream and the selected candidate pair out of a stats report. */
export function readQualitySample(report: Pick<RTCStatsReport, 'forEach'>, iceState: string): QualitySample {
  const sample: QualitySample = { packetsLost: 0, packetsReceived: 0, jitter: null, roundTripTime: null, iceState };
  report.forEach((value: unknown) => {
    const stat = value as Stat;
    if (stat.type === 'inbound-rtp' && (stat.kind === 'audio' || stat.mediaType === 'audio')) {
      sample.packetsLost += Math.max(0, num(stat.packetsLost) ?? 0);
      sample.packetsReceived += Math.max(0, num(stat.packetsReceived) ?? 0);
      const jitter = num(stat.jitter);
      if (jitter !== null) sample.jitter = Math.max(sample.jitter ?? 0, jitter);
    }
    if (stat.type === 'candidate-pair' && stat.state === 'succeeded' && (stat.nominated === true || stat.selected === true)) {
      const rtt = num(stat.currentRoundTripTime);
      if (rtt !== null) sample.roundTripTime = rtt;
    }
  });
  return sample;
}

export function assessQuality(prev: QualitySample | null, cur: QualitySample): Quality {
  if (cur.iceState === 'disconnected') return 'weak';
  if (cur.jitter !== null && cur.jitter > JITTER_LIMIT_SECONDS) return 'weak';
  if (cur.roundTripTime !== null && cur.roundTripTime > RTT_LIMIT_SECONDS) return 'weak';
  if (prev) {
    const lost = cur.packetsLost - prev.packetsLost;
    const received = cur.packetsReceived - prev.packetsReceived;
    const total = lost + received;
    if (lost > 0 && total > 0 && lost / total > LOSS_LIMIT) return 'weak';
  }
  return 'good';
}
