/**
 * What a refusal of our own server without a code we know means, for the routes that ask Meta once and answer 502 when Meta gave no
 * clear answer. Null: nobody knows whether Meta was asked (a gateway's 502 to 504, a timeout). A 500 is ours, from before Meta.
 */
export type RefusedStatus = 'signed_out' | 'plan' | 'forbidden' | 'not_found' | 'busy' | 'failed';

const BY_STATUS: Record<number, RefusedStatus | null> = {
  401: 'signed_out', 402: 'plan', 403: 'forbidden', 404: 'not_found', 408: null, 429: 'busy', 500: 'failed',
};

export const refusedStatus = (status: number): RefusedStatus | null =>
  status in BY_STATUS ? BY_STATUS[status] : status >= 400 && status < 500 ? 'failed' : null;
