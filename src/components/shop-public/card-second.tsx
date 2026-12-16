'use client';

import { createContext, useContext, type ReactNode } from 'react';
import css from './shop-frame.module.css';

const Second = createContext(false);

/** Says once, for every product card in the shop, whether a card shows the product's second picture under the pointer. */
export const SecondPictures = ({ on, children }: { on: boolean; children: ReactNode }) => <Second.Provider value={on}>{children}</Second.Provider>;

/** A product's second picture, lying unseen on the first. Where nothing can point (a phone) it is not drawn, so it is not loaded either. */
export function SecondPicture({ src, srcSet, sizes }: { src: string; srcSet?: string; sizes: string }) {
  if (!useContext(Second)) return null;
  // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
  return <img src={src} srcSet={srcSet} sizes={sizes} alt="" loading="lazy" className={`${css.second} absolute inset-0 size-full object-cover`} />;
}
