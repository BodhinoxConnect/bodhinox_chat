import { redirect } from 'next/navigation';
import { MOVED_PAGES } from '@/lib/channels/moved-pages';

// WhatsApp › Automations is the one Automation list, filtered to WhatsApp; a rule still opens at /whatsapp/automations/[id]/edit.
// src/proxy.ts answers this first as a real redirect; this is the fallback.
export default function WhatsAppAutomationsPage() {
  redirect(MOVED_PAGES['/whatsapp/automations']);
}
