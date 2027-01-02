// POST /api/integrations/clevertap/secret (backlog 276), admins: a new webhook secret, shown once. The old one stops working at once.
import { rotateClevertapSecret } from '@/lib/integrations/clevertap/connection';
import { clevertapChange } from '@/lib/integrations/clevertap/routes';

export const runtime = 'nodejs';

export const POST = (request: Request) => clevertapChange(request, async (actor) => ({ secret: await rotateClevertapSecret(actor) }));
