/** v1.4-i: the switch and the fixed limits of the automatic best-customer groups. */

/** RFM_SEGMENTS_ENABLED is exactly 'true' (web and worker, read when used). Default off. */
export function rfmSegmentsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.RFM_SEGMENTS_ENABLED === 'true';
}

/** From this many buyers a workspace's own fifths set the cut points; below it they are fixed. */
export const RFM_MIN_BUYERS_FOR_QUINTILES = 50;
/** Days since the last order. */
export const RFM_FIXED_RECENCY = [30, 60, 120, 240];
/** Orders. */
export const RFM_FIXED_FREQUENCY = [1, 2, 4, 7];
/** Local hour from which the nightly job may run. */
export const RFM_REFRESH_HOUR = 3;
/** Buyers scored per transaction, and the most transactions in one run. */
export const RFM_BATCH = 5000;
export const RFM_MAX_BATCHES = 400;
