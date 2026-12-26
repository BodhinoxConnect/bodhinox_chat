'use client';

import { createContext } from 'react';
import type { PageArea } from '@/lib/auth/page-areas';

/** The area of the screen around a component (AreaScope in use-area.tsx); 'own' outside every area. */
export const AreaContext = createContext<PageArea>('own');
