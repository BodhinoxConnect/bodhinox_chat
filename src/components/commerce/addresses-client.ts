"use client";
// A contact's saved addresses in the browser (A07, 175): the calls of the contact page (contact-addresses.tsx) and of
// "Deliver to" in the New order window, and how one is written on a line.
import { authFetch } from "@/lib/auth/client";
import type { ContactAddresses } from "@/lib/commerce/contact-addresses";
import type { SavedAddress } from "@/lib/commerce/shop-customer";
import { countryName } from "@/lib/geo/country";

export type { ContactAddresses, SavedAddress };
export type AddressFields = Omit<SavedAddress, "id">;
export type AddressAnswer = { ok: true; data: ContactAddresses } | { ok: false; code: string; field?: string };

/** "12 MG Road, Bengaluru, Karnataka, 560001, India", without the person and the number. */
export const addressText = (a: SavedAddress, locale: string): string =>
  [a.line1, a.line2, a.city, a.state, a.postal_code, countryName(locale, a.country)].filter(Boolean).join(", ");

/** Reads, adds (POST), changes (PUT) or deletes; every one answers the fresh list. Never throws. */
export async function contactAddresses(contactId: string, method: "GET" | "POST" | "PUT" | "DELETE" = "GET", addressId?: string, address?: AddressFields): Promise<AddressAnswer> {
  const url = `/api/contacts/${encodeURIComponent(contactId)}/addresses${addressId ? `/${encodeURIComponent(addressId)}` : ""}`;
  try {
    const res = await authFetch(url, { method, cache: "no-store",
      ...(address ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(address) } : {}) });
    const body = (await res.json().catch(() => null)) as (ContactAddresses & { code?: string; field?: string }) | null;
    if (res.ok && body?.addresses) return { ok: true, data: body };
    return { ok: false, code: body?.code ?? "failed", field: body?.field };
  } catch {
    return { ok: false, code: "failed" };
  }
}
