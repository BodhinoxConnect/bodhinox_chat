// POST /api/integrations/clevertap/send-all (backlog 276), admins: sends every contact, in batches by the worker.
import { getClevertapSettings, sendAllContacts } from '@/lib/integrations/clevertap/connection';
import { clevertapChange } from '@/lib/integrations/clevertap/routes';

export const runtime = 'nodejs';

export const POST = (request: Request) => clevertapChange(request, async (actor) => {
  await sendAllContacts(actor);
  return { settings: await getClevertapSettings(actor) };
});
