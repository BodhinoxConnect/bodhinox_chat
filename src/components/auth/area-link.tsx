'use client';

import Link from 'next/link';
import type { ComponentProps } from 'react';

import { useAreaAccess } from '@/hooks/use-area';

/**
 * A link to a page of another area. When the member's custom role has no access there (v3.2-a) the words stay as plain
 * text; `hide` leaves out a link that is only an action ("Open chat"). For everyone else it is the plain Link.
 */
export function AreaLink({ hide = false, ...props }: Omit<ComponentProps<typeof Link>, 'href'> & { href: string; hide?: boolean }) {
  const { isOpen } = useAreaAccess();
  if (isOpen(props.href)) return <Link {...props} />;
  if (hide) return null;
  const plain = props.className?.split(/\s+/).filter((name) => !/^(text-primary|(hover|focus-visible):.*|underline)$/.test(name)).join(' ');
  return <span className={plain}>{props.children}</span>;
}
