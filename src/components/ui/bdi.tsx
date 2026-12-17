import { stripBidi } from '@/lib/ui/bidi';

/** A name or label someone typed: keeps its own direction and cannot reorder the text beside it. */
export function Bdi({ children, className }: { children: string | null | undefined; className?: string }) {
  return <bdi className={className}>{stripBidi(children ?? '')}</bdi>;
}

/** A phone number, handle, email or code: always reads left to right, also inside an Arabic sentence. */
export function Ltr({ children, className }: { children: string | null | undefined; className?: string }) {
  return <bdi dir="ltr" className={className}>{stripBidi(children ?? '')}</bdi>;
}
