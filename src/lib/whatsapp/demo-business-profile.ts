// Sample details for the numbers scripts/dev/demo seeds. They do not exist at Meta, so in local development the
// profile panel and the chat link card would stay empty. Never used in production.
import type { BusinessProfile } from './business-profile';

const DEMO_WABA_ID = 'demo-waba-1';

type DemoNumber = { waba_id?: string | null; is_default?: boolean | null };

const isDemo = (number: DemoNumber) => process.env.NODE_ENV === 'development' && number.waba_id === DEMO_WABA_ID;

/** A phone number from the range reserved for fiction, so a demo chat link never reaches a real person. */
export const demoPhoneNumber = (number: DemoNumber): string | null =>
  isDemo(number) ? (number.is_default ? '12025550143' : '12025550172') : null;

export function demoBusinessProfile(number: DemoNumber): BusinessProfile | null {
  if (!isDemo(number)) return null;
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
