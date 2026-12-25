import { redirect } from "next/navigation";
import { storeSettingsHref } from "@/components/commerce/settings/store-settings-sections";

// Store settings live in Settings › Shop now; old links (the menu, the store checklist, ?section=) land there.
export default async function StoreSettingsPage({ searchParams }: { searchParams: Promise<{ section?: string | string[] }> }) {
  const { section } = await searchParams;
  redirect(storeSettingsHref(typeof section === "string" ? section : null));
}
