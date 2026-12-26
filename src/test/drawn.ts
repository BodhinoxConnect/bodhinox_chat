import { isValidElement, type ReactNode } from 'react';

/** For tests without a DOM: what a component function returned, as a flat list. */
export type Props = Record<string, unknown> & { children?: ReactNode };
export type Drawn = { name: string; type: unknown; props: Props };

/** Every element drawn, without calling the components inside it; an element in a property counts too. */
export function elements(node: unknown, out: Drawn[] = []): Drawn[] {
  if (Array.isArray(node)) node.forEach((child) => elements(child, out));
  else if (isValidElement<Props>(node)) {
    out.push({ name: typeof node.type === 'function' ? node.type.name : String(node.type), type: node.type, props: node.props });
    for (const value of Object.values(node.props)) elements(value, out);
  }
  return out;
}
export const text = (node: unknown): string => (Array.isArray(node) ? node.map(text).join('')
  : isValidElement<Props>(node) ? text(node.props.children) : typeof node === 'string' || typeof node === 'number' ? String(node) : '');
export const find = (drawn: Drawn[], name: string, match: (props: Props) => boolean = () => true) => drawn.find((e) => e.name === name && match(e.props));
export const labelled = (label: string) => (props: Props) => props['aria-label'] === label;
