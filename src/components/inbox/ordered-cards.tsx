import { Children, isValidElement, type ReactNode } from 'react';

/**
 * Its children by their key, in `order`: the elements themselves move, so the Tab key and screen readers follow.
 * A child whose key is not in the order goes to the end.
 */
export function OrderedCards({ order, children }: { order: readonly string[]; children: ReactNode }) {
  const place = (child: ReactNode) => {
    // Children.toArray writes the key "tags" as ".$tags".
    const at = isValidElement(child) ? order.indexOf(String(child.key).replace(/^\.\$/, '')) : -1;
    return at < 0 ? order.length : at;
  };
  return <>{Children.toArray(children).sort((a, b) => place(a) - place(b))}</>;
}
