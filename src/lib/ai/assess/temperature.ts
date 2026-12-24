// Khaga's lead temperature: hot from 70, warm from 40, cold below. One place for the badge,
// the panel ring and the contacts filter, so a filter always matches the badges shown.
export const LEAD_TEMPERATURES = ['hot', 'warm', 'cold'] as const;
export type LeadTemperature = (typeof LEAD_TEMPERATURES)[number];

/** Lowest and highest score of each temperature. */
export const LEAD_BOUNDS: Record<LeadTemperature, readonly [min: number, max: number]> = {
  hot: [70, 100],
  warm: [40, 69],
  cold: [0, 39],
};

export const leadTemperature = (score: number): LeadTemperature =>
  score >= LEAD_BOUNDS.hot[0] ? 'hot' : score >= LEAD_BOUNDS.warm[0] ? 'warm' : 'cold';
