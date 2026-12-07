'use client';

import { createContext, useContext } from 'react';

/**
 * Opens the phone Preview starting at one step (the eye on a canvas card).
 * Provided by the flow editor shell; null outside it, where the eye is not shown.
 */
export const PreviewFromContext = createContext<((nodeKey: string) => void) | null>(null);

export function useOpenPreviewAt(): ((nodeKey: string) => void) | null {
  return useContext(PreviewFromContext);
}
