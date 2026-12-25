import { redirect } from 'next/navigation';
import { MOVED_PAGES } from '@/lib/channels/moved-pages';

// Instagram › Automations is the one Automation list, filtered to Instagram; a rule still opens at /instagram/automations/[id]/edit.
// src/proxy.ts answers this first as a real redirect; this is the fallback.
export default function InstagramAutomationsPage() {
  redirect(MOVED_PAGES['/instagram/automations']);
}
