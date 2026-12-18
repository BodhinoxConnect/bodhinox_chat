/**
 * v2.4-e1: one sign-up from the link-in-bio page's form (POST /api/public/store/<handle>/link-signup), behind
 * LINK_PAGE_V2_ENABLED and the plan key link_page_plus, on a page whose sign-up block is on.
 *
 * A sign-up is an unverified lead typed by an anonymous visitor (master plan section 10.1). It is saved to link_page_signups
 * only: it never creates or changes a contact, never tags one and never grants any opt-in; staff add a contact by hand. The
 * answer is always { ok: true }, so it never shows whether the address is already known, and a repeat sign-up changes nothing.
 * Bot checks as on the other public forms: the route's Origin check and burst budget, a honeypot field (`website`), and two
 * durable limits (5 per IP per hour, 500 per shop per day). Nothing is logged but the error code.
 */
import { parseSignup } from './link-page-rules';
import { linkPageV2Enabled } from './link-page-config';
import { linkPagePlusTx } from './link-page';
import { enforceShopLimit, inShopTenant, isShopHidden, resolvePublicShop } from './public-shop';

export interface LinkPageSignupResult { ok: true }

const OK: LinkPageSignupResult = { ok: true };

/** null = 404 (switch off, no such shop, the shop is hidden, or the page has no sign-up block). */
export async function submitLinkPageSignup(handle: string, body: Record<string, unknown>, ip: string,
  env: Record<string, string | undefined> = process.env): Promise<LinkPageSignupResult | null> {
  if (!linkPageV2Enabled(env)) return null;
  // The honeypot: people never see this field, so a filled one is a bot. It gets the normal answer and nothing is written.
  if (body.website !== undefined && body.website !== null && body.website !== '') return OK;
  // The phone is checked here if sent; it is kept only when the page asks for one.
  const input = parseSignup(body, { askPhone: true });
  const accountId = await resolvePublicShop(handle);
  if (!accountId) return null;
  await enforceShopLimit('linkSignupIp', ip);
  await enforceShopLimit('linkSignupShop', accountId);
  try {
    return await inShopTenant(accountId, async (tx) => {
      const [page] = await tx.$queryRaw<{ enabled: boolean; signup_enabled: boolean; signup_ask_phone: boolean }[]>`
        SELECT enabled, signup_enabled, signup_ask_phone FROM shop_link_page WHERE account_id=${accountId}::uuid`;
      if (!page?.enabled || !page.signup_enabled || !(await linkPagePlusTx(tx, accountId, env))) return null;
      const phone = page.signup_ask_phone ? input.phone : null;
      // One row per address per workspace; a repeat (or someone else typing the same address) changes nothing.
      await tx.$executeRaw`INSERT INTO link_page_signups(account_id, email, name, typed_phone, consent_at)
        VALUES (${accountId}::uuid, ${input.email}, ${input.name}, ${phone}, now())
        ON CONFLICT (account_id, email) DO NOTHING`;
      return OK;
    });
  } catch (error) {
    if (isShopHidden(error)) return null;
    throw error;
  }
}
