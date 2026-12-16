'use client';

import type { ReactNode } from 'react';
import { DirectionProvider } from '@base-ui/react/direction-provider';

/** Tells the menus, tabs, sliders and popovers (Base UI) which way the page reads. `<html dir>` does the rest. */
export function AppDirection({ dir, children }: { dir: 'ltr' | 'rtl'; children: ReactNode }) {
  return <DirectionProvider direction={dir}>{children}</DirectionProvider>;
}
