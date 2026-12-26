// /api/voice/wallet — the workspace's calling balance (ca3-a). An owner or admin with the 'settings.billing' permission. Money is in paise
// without GST. 404 while calls are not charged (switched off, or no price), except that money that is left stays visible.
// GET  the balance, the price, the two limits and whether money can be added (WalletView).
// PUT  { daily_cap_rupees?, monthly_cap_rupees? }: at least one, in whole rupees, null for no limit. One that is left out stays as it is, so an
//      old page never puts back an old limit. The same reply. 400 'invalid'; 404 while calls are not charged.
//      A limit stops the next call, never one that is running. Audited: voice.wallet.limits_updated.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { getWallet, saveWalletCaps } from '@/lib/voice/wallet/view';
import { json, notFound, voiceRoute } from '../_lib/guard';

const cap = z.int().min(1).max(10_000_000).nullable();
const bodySchema = z.strictObject({ daily_cap_rupees: cap.optional(), monthly_cap_rupees: cap.optional() }).refine((body) => Object.keys(body).length > 0);

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'settings.billing', limit: { name: 'wallet-read', rule: { limit: 120, windowMs: 60_000 } }, evenWhenOff: true },
  async (member) => {
    const wallet = await getWallet(member);
    return wallet ? json(wallet) : notFound();
  });

export const PUT = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'settings.billing', limit: { name: 'wallet', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const wallet = await saveWalletCaps(member, parsed.data);
    return wallet ? json(wallet) : notFound();
  });
