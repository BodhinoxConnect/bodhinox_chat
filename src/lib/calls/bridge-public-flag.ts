/** Browser mirror of callBridgeEnabled (v2.0-h). Next inlines the literal process.env.NEXT_PUBLIC_ name at build. */
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';

export function callBridgePublicEnabled(): boolean {
  return callingPublicEnabled() && process.env.NEXT_PUBLIC_WHATSAPP_CALL_BRIDGE_ENABLED === 'true';
}
