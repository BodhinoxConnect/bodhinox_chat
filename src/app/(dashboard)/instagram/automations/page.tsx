import { redirect } from 'next/navigation';

// Instagram › Automations is the one Automation list, filtered to Instagram; a rule still opens at /instagram/automations/[id]/edit.
export default function InstagramAutomationsPage() {
  redirect('/automation?channel=instagram');
}
