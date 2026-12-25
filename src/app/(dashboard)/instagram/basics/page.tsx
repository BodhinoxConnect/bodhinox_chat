import { redirect } from 'next/navigation';
import { MOVED_PAGES } from '@/lib/channels/moved-pages';

// Instagram › Basics moved to the Automation section's Basic tab, opened on Instagram.
// src/proxy.ts answers this first as a real redirect; this is the fallback.
export default function InstagramBasicsPage() {
  redirect(MOVED_PAGES['/instagram/basics']);
}
