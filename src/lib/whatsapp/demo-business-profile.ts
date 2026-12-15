// Sample business profile for the numbers scripts/dev/demo seeds. They do not exist at Meta, so in local
// development the profile panel would only ever show its error. Never used in production.
import type { BusinessProfile } from './business-profile';

const DEMO_WABA_ID = 'demo-waba-1';

export function demoBusinessProfile(number: { waba_id: string | null; is_default?: boolean | null }): BusinessProfile | null {
  if (process.env.NODE_ENV !== 'development' || number.waba_id !== DEMO_WABA_ID) return null;
  const support = !number.is_default;
  return {
    about: support ? 'Order help and returns, 9:30 to 18:30' : 'Open every day, 9:30 to 18:30',
    description: support
      ? 'Send your order number and we will track it, change it or arrange a return.'
      : 'Cotton kurtas, bags and home linen made in small batches. Delivery across India.',
    address: '12 Example Road, Bengaluru',
    email: support ? 'support@example.com' : 'hello@example.com',
    websites: support ? ['https://example.com/help'] : ['https://example.com', 'https://example.com/shop'],
    vertical: support ? 'PROF_SERVICES' : 'APPAREL',
    profile_picture_url: '/shop-samples/sample-1.svg',
  };
}
