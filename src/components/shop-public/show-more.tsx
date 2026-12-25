'use client';

/**
 * "Show more" under a product list: the next page is added below the ones on screen. It is a plain link to the list with one page
 * more, so it works without JavaScript and the address can be shared. With JavaScript the page stays where it is, the keyboard
 * moves to the first new product and the number shown is read out.
 */
import { useEffect, useRef, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useShopPath } from './shop-nav';

export function ShowMore({ href, label, busy, shown, status }: {
  /** The list with one page more, or null when everything is shown. */
  href: string | null;
  label: string; busy: string;
  /** How many cards are on screen, and the words that say so. */
  shown: number; status: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const said = useRef<HTMLParagraphElement>(null);
  const from = useRef<number | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  const shopPath = useShopPath();

  useEffect(() => {
    const at = from.current;
    if (at === null || shown <= at) return;
    from.current = null;
    // The grid of cards is just above this box.
    const card = box.current?.previousElementSibling?.querySelectorAll<HTMLElement>('[data-product-card]')[at];
    (card?.matches('a') ? card : card?.querySelector('a'))?.focus();
    if (said.current) said.current.textContent = status;
  }, [shown, status]);

  return (
    <div ref={box} className="flex flex-col items-center">
      <p ref={said} role="status" className="sr-only" />
      {href && (
        <a href={shopPath(href)} rel="next" aria-busy={pending}
          className="inline-flex min-h-11 items-center rounded-[var(--shop-button-radius)] border border-black/15 px-5 text-sm font-medium"
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            if (pending) return;
            from.current = shown;
            start(() => router.replace(shopPath(href), { scroll: false }));
          }}>
          {pending ? busy : label}
        </a>
      )}
    </div>
  );
}
