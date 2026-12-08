import { redirect } from 'next/navigation';

import { guidedSetupPath } from '@/lib/channels/routes';

// Instagram › Quick automations moved into My Automations: its guided setups open as a side sheet there
// (New automation › Guided setup) and its templates are in the New automation window. Old links land on
// the same setup, flow (?edit=) or, with neither, the New automation window on Instagram.
export default async function InstagramQuickAutomationsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const wizard = typeof params.wizard === 'string' ? params.wizard : null;
  const edit = typeof params.edit === 'string' ? params.edit : null;
  if (edit) redirect(`/automation?edit=${encodeURIComponent(edit)}`);
  redirect(wizard ? guidedSetupPath(wizard) : '/automation?channel=instagram&new=1');
}
