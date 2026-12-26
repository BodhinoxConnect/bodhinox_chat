// GET /api/voice/wallet/entries?before= — the history of the calling balance, newest first, 50 at a time (ca3-a). For the same members as
// /api/voice/wallet, and 404 when that is. `before`: the `next` of the page above; 400 'invalid' for anything else.
import { walletEntries } from '@/lib/voice/wallet/view';
import { json, notFound, voiceRoute } from '../../_lib/guard';

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'settings.billing', limit: { name: 'wallet-entries', rule: { limit: 120, windowMs: 60_000 } }, evenWhenOff: true },
  async (member) => {
    const before = new URL(request.url).searchParams.get('before');
    if (before !== null && !/^[1-9]\d{0,17}$/.test(before)) return json({ error: 'invalid', code: 'invalid' }, 400);
    const page = await walletEntries(member, before);
    return page ? json(page) : notFound();
  });
