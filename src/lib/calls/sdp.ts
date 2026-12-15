/** Shape check for a browser's SDP answer before it is stored or sent to Meta (v2.0-b). Never logged. */
import { MAX_SDP_LENGTH } from '@/lib/whatsapp/calling/parse';

export { MAX_SDP_LENGTH };

export function isValidSdpAnswer(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0 && value.length <= MAX_SDP_LENGTH
    && value.startsWith('v=0')
    && value.includes('m=audio')
    && value.includes('a=fingerprint:');
}
