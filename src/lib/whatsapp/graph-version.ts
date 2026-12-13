/**
 * The one Graph API version for every WhatsApp Cloud API call, the template
 * sync, the health sync and the Embedded Signup popup (FB.init). Client-safe:
 * no imports. Instagram and ads pin their own versions.
 *
 * v27.0 (Nov 2026). Checked against Meta's changelogs v22-v27 on 2026-12-13: no
 * versioned change breaks an endpoint or field we call. From v24 messaging_limit_tier
 * reports the portfolio limit; health sync already prefers
 * whatsapp_business_manager_messaging_limit. v21.0 is removed on 21 Jan 2027.
 */
export const WHATSAPP_GRAPH_VERSION = 'v27.0';
export const WHATSAPP_GRAPH_BASE = `https://graph.facebook.com/${WHATSAPP_GRAPH_VERSION}`;
