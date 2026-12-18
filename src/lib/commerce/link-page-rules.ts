/**
 * Store plan Phase 8, batch 6: the link-in-bio page's rules. Pure: what an admin may save (a short bio, a capped list of
 * links with plain http(s) URLs, a few featured products) and what a visitor is shown.
 */
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { cleanLinkUrl, LINK_PAGE_LIMITS, type PageLink } from './link-page-limits';
import { StoreError } from './store-settings';

export { cleanLinkUrl, LINK_PAGE_LIMITS, type PageLink };

const CONTROL = /[\u0000-\u001f\u007f]/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** v2.4-e1: the sign-up block's settings; present only while LINK_PAGE_V2_ENABLED is on. */
export interface LinkPageSignupInput { enabled: boolean; title: string | null; askPhone: boolean }

export interface LinkPageInput {
  enabled: boolean; bio: string | null; links: PageLink[]; featuredProductIds: string[];
  /** Only while the switch is on and the body sends it; absent = the stored sign-up settings are left as they are. */
  signup?: LinkPageSignupInput;
}

/** maxLinks: 12, or 100 while the switch is on (the plan check is in saveLinkPage). signup: whether a `signup` object is read. */
export interface LinkPageParseOptions { maxLinks: number; signup: boolean }

const DEFAULT_PARSE: LinkPageParseOptions = { maxLinks: LINK_PAGE_LIMITS.links, signup: false };

export function parseLinkPage(body: unknown, options: LinkPageParseOptions = DEFAULT_PARSE): LinkPageInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StoreError('invalid');
  const b = body as Record<string, unknown>;
  if (typeof b.enabled !== 'boolean') throw new StoreError('invalid', { field: 'enabled' });
  let bio: string | null = null;
  if (b.bio !== null && b.bio !== undefined && b.bio !== '') {
    if (typeof b.bio !== 'string') throw new StoreError('invalid', { field: 'bio' });
    bio = b.bio.trim();
    if (!bio || bio.length > LINK_PAGE_LIMITS.bio || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(bio)) throw new StoreError('invalid', { field: 'bio' });
  }
  if (!Array.isArray(b.links) || b.links.length > options.maxLinks) throw new StoreError('invalid', { field: 'links' });
  const links = b.links.map((entry, i): PageLink => {
    const e = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const label = typeof e.label === 'string' ? e.label.trim() : '';
    const url = cleanLinkUrl(e.url);
    if (!label || label.length > LINK_PAGE_LIMITS.label || CONTROL.test(label)) throw new StoreError('invalid', { field: `links.${i}.label` });
    if (!url) throw new StoreError('invalid', { field: `links.${i}.url` });
    return { label, url };
  });
  if (!Array.isArray(b.featured_product_ids) || b.featured_product_ids.length > LINK_PAGE_LIMITS.featured) throw new StoreError('invalid', { field: 'featured_product_ids' });
  const featured = b.featured_product_ids.map((id) => {
    if (typeof id !== 'string' || !UUID.test(id)) throw new StoreError('invalid', { field: 'featured_product_ids' });
    return id.toLowerCase();
  });
  const input: LinkPageInput = { enabled: b.enabled, bio, links, featuredProductIds: [...new Set(featured)] };
  if (options.signup && b.signup !== undefined) input.signup = parseSignupSettings(b.signup);
  return input;
}

function parseSignupSettings(value: unknown): LinkPageSignupInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new StoreError('invalid', { field: 'signup' });
  const s = value as Record<string, unknown>;
  if (typeof s.enabled !== 'boolean') throw new StoreError('invalid', { field: 'signup.enabled' });
  if (typeof s.ask_phone !== 'boolean') throw new StoreError('invalid', { field: 'signup.ask_phone' });
  let title: string | null = null;
  if (s.title !== null && s.title !== undefined && s.title !== '') {
    if (typeof s.title !== 'string') throw new StoreError('invalid', { field: 'signup.title' });
    title = s.title.trim() || null;
    if (title && (title.length > LINK_PAGE_LIMITS.signupTitle || CONTROL.test(title))) throw new StoreError('invalid', { field: 'signup.title' });
  }
  return { enabled: s.enabled, title, askPhone: s.ask_phone };
}

export interface SignupInput { email: string; name: string | null; phone: string | null }

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

/**
 * v2.4-e1: one sign-up from the public link page. email is required (trimmed, lowercased); name and phone are optional; a phone
 * is read only when the page asks for one (otherwise dropped) and must be a full international number; consent must be
 * exactly true. Throws StoreError('invalid', { field }) or StoreError('consent_required'). The honeypot is checked before this.
 */
export function parseSignup(body: Record<string, unknown>, { askPhone }: { askPhone: boolean }): SignupInput {
  if (typeof body.email !== 'string') throw new StoreError('invalid', { field: 'email' });
  const email = body.email.trim().toLowerCase();
  if (email.length < 3 || email.length > LINK_PAGE_LIMITS.signupEmail || !EMAIL.test(email) || CONTROL.test(email)) throw new StoreError('invalid', { field: 'email' });
  let name: string | null = null;
  if (body.name !== undefined && body.name !== null && body.name !== '') {
    if (typeof body.name !== 'string') throw new StoreError('invalid', { field: 'name' });
    name = body.name.trim();
    if (name.length > LINK_PAGE_LIMITS.signupName || CONTROL.test(name)) throw new StoreError('invalid', { field: 'name' });
    if (!name) name = null;
  }
  let phone: string | null = null;
  if (askPhone && body.phone !== undefined && body.phone !== null && body.phone !== '') {
    if (typeof body.phone !== 'string' || body.phone.length > 32) throw new StoreError('invalid', { field: 'phone' });
    phone = parseInternationalPhone(body.phone);
    if (!phone) throw new StoreError('invalid', { field: 'phone' });
  }
  if (body.consent !== true) throw new StoreError('consent_required');
  return { email, name, phone };
}

/** What the stored JSON reads back as: anything that no longer passes is dropped, never shown. At most `max` entries are read. */
export function readStoredLinks(value: unknown, max: number = LINK_PAGE_LIMITS.links): PageLink[] {
  if (!Array.isArray(value)) return [];
  const out: PageLink[] = [];
  for (const entry of value.slice(0, max)) {
    const e = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const url = cleanLinkUrl(e.url);
    if (url && typeof e.label === 'string' && e.label.trim()) out.push({ label: e.label.trim().slice(0, LINK_PAGE_LIMITS.label), url });
  }
  return out;
}
