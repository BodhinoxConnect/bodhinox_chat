"use client";

import { useState } from "react";
import { ThemeEditor } from "@/components/commerce/store-site/theme-editor";
import { useAuth } from "@/hooks/use-auth";

export default function OnlineStoreEditorPage() {
  const { accountId } = useAuth();
  const [shop, setShop] = useState({ id: accountId, n: 0 });
  // Another shop is another builder. The first one known is not a change, and neither is the moment while the profile is read again.
  if (accountId && accountId !== shop.id) setShop({ id: accountId, n: shop.id ? shop.n + 1 : shop.n });
  return <ThemeEditor key={shop.n} />;
}
