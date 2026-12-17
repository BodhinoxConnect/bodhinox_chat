// The page exists only while the status page is served in the app (v1.4-n).
import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { statusPageMode } from '@/lib/status/config';

export default function PlatformStatusLayout({ children }: { children: ReactNode }) {
  if (statusPageMode() !== 'in_app') notFound();
  return children;
}
