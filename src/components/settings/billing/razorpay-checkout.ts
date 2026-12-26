'use client';

// Razorpay Checkout for platform subscriptions and for adding money to the calling
// balance (ca3-a). The script is loaded only when an admin pays. Its success callback
// changes nothing on our side: the plan or the balance changes when the provider's
// signed webhook confirms the payment.

const SCRIPT = 'https://checkout.razorpay.com/v1/checkout.js';

type RazorpayOptions = ({ subscription_id: string } | { order_id: string; amount: number; currency: 'INR'; notes: Record<string, string> }) & {
  key: string;
  name: string;
  description: string;
  prefill: { name: string; email: string };
  handler: () => void;
  modal: { ondismiss: () => void };
};
type RazorpayCtor = new (options: RazorpayOptions) => { open: () => void };

let loading: Promise<RazorpayCtor> | null = null;

function loadScript(): Promise<RazorpayCtor> {
  const existing = (window as unknown as { Razorpay?: RazorpayCtor }).Razorpay;
  if (existing) return Promise.resolve(existing);
  loading ??= new Promise<RazorpayCtor>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.async = true;
    script.onload = () => {
      const ctor = (window as unknown as { Razorpay?: RazorpayCtor }).Razorpay;
      if (ctor) resolve(ctor); else reject(new Error('Checkout unavailable'));
    };
    script.onerror = () => reject(new Error('Checkout unavailable'));
    document.head.appendChild(script);
  }).catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

interface SessionBase {
  key_id: string;
  prefill: { name: string; email: string };
}
export interface CheckoutSession extends SessionBase {
  subscription_id: string;
  short_url: string | null;
}
/** A one-time payment, as POST /api/voice/wallet/topups answers it. `amount` is in paise with GST; `notes` go to Razorpay unchanged. */
export interface OrderSession extends SessionBase {
  order_id: string;
  amount: number;
  notes: Record<string, string>;
}

export type CheckoutOutcome = 'authorised' | 'dismissed' | { redirect: string };

/**
 * Opens Checkout; resolves 'authorised' when the buyer finished, 'dismissed'
 * when they closed it, or `{ redirect }` with the provider's hosted page when
 * the script could not load. The caller shows that page as a link: opening a
 * tab here, after awaited requests, would be stopped by popup blockers.
 */
export async function openCheckout(session: CheckoutSession | OrderSession, text: { name: string; description: string }): Promise<CheckoutOutcome> {
  let Razorpay: RazorpayCtor;
  try {
    Razorpay = await loadScript();
  } catch {
    if ('short_url' in session && session.short_url?.startsWith('https://')) return { redirect: session.short_url };
    throw new Error('Checkout unavailable');
  }
  return new Promise((resolve) => {
    new Razorpay({
      key: session.key_id,
      ...('order_id' in session ? { order_id: session.order_id, amount: session.amount, currency: 'INR' as const, notes: session.notes }
        : { subscription_id: session.subscription_id }),
      name: text.name,
      description: text.description,
      prefill: session.prefill,
      handler: () => resolve('authorised'),
      modal: { ondismiss: () => resolve('dismissed') },
    }).open();
  });
}
