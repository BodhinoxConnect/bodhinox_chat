import { redirect } from 'next/navigation';

// WhatsApp › Automations is the one Automation list, filtered to WhatsApp; a rule still opens at /whatsapp/automations/[id]/edit.
export default function WhatsAppAutomationsPage() {
  redirect('/automation?channel=whatsapp');
}
