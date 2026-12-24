'use client';

/**
 * The filter form of a product list. It is a plain GET form and works without JavaScript. With it, a change made in the sheet on
 * phones shows at once, so the sheet's button can say how many products there are ("Show 12 products") and only closes it.
 */
import { startTransition, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useShopPath } from './shop-nav';

const never = () => () => {};

export function ListForm({ sheet, action, address, className, show, apply, children }: {
  /** The id of the sheet the form is in. */
  sheet: string;
  action: string;
  /** What the server drew the form from: another one draws it again. */
  address: string;
  className: string; show: string; apply: string; children: ReactNode;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const router = useRouter();
  const shopPath = useShopPath();
  const live = useSyncExternalStore(never, () => true, () => false);
  // A box on the page keeps what was chosen before unless the form is drawn again; after a change made here it is already right,
  // and drawing it again would close the group in use and lose the keyboard's place.
  const [form, setForm] = useState({ address, key: address, keep: false });
  if (form.address !== address) setForm({ address, key: form.keep ? form.key : address, keep: false });

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const onChange = () => {
      let open = false;
      try { open = !!document.getElementById(sheet)?.matches(':popover-open'); } catch { /* a browser without popovers: the button submits */ }
      if (!open) return;
      const query = new URLSearchParams();
      new FormData(node).forEach((value, name) => { if (typeof value === 'string' && value) query.append(name, value); });
      setForm((now) => ({ ...now, keep: true }));
      startTransition(() => router.replace(shopPath(`${action}?${query.toString()}`), { scroll: false }));
    };
    node.addEventListener('change', onChange);
    return () => node.removeEventListener('change', onChange);
  }, [form.key, sheet, action, router, shopPath]);

  const button = 'h-11 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 text-sm font-semibold text-[var(--shop-on-primary)]';
  return (
    <form ref={ref} key={form.key} method="get" action={shopPath(action)} className={className}>
      {children}
      <button type={live ? 'button' : 'submit'} {...(live && { popoverTarget: sheet, popoverTargetAction: 'hide' as const })} aria-live="polite"
        className={`${button} sticky bottom-0 @3xl:hidden`}>{live ? show : apply}</button>
      <button type="submit" className={`${button} hidden @3xl:block`}>{apply}</button>
    </form>
  );
}
