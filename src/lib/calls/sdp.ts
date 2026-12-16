/** Shape check for a browser's SDP answer (v2.0-b) or offer (v2.0-c) before it is stored or sent to Meta. Never logged. */
import { MAX_SDP_LENGTH } from '@/lib/whatsapp/calling/parse';

export { MAX_SDP_LENGTH };

export function isValidSdpAnswer(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0 && value.length <= MAX_SDP_LENGTH
    && value.startsWith('v=0')
    && value.includes('m=audio')
    && value.includes('a=fingerprint:');
}

/** An offer has the same shape; the direction is in the request, not in the SDP. */
export const isValidSdpOffer = isValidSdpAnswer;
