/** v1.4-i: the automatic best-customer groups. No server imports: the segment builder and the cards read this file. */

/** Every buyer is in exactly one of these (contact_purchase_stats.segment). */
export const RFM_BASE_GROUPS = ['champions', 'loyal', 'new', 'promising', 'at_risk', 'cant_lose', 'lost'] as const;
/** big_spenders overlaps the others: the top spend score (contact_purchase_stats.big_spender). */
export const RFM_GROUPS = [...RFM_BASE_GROUPS, 'big_spenders'] as const;
export type RfmBaseGroup = (typeof RFM_BASE_GROUPS)[number];
export type RfmGroup = (typeof RFM_GROUPS)[number];
