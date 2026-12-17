'use client';

import type { CrmProvider } from '@/lib/integrations/crm/providers';

/** Where an admin will paste the keys of a CRM without a sign-in page. v2.1-g fills it in for LeadSquared. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the props v2.1-g needs
export function CrmKeyForm(props: { provider: CrmProvider; onConnected: () => void }) {
  return null;
}
