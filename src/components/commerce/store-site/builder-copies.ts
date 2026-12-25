/** The builder's side of store-draft-copy.ts: this tab's own copy, and the ones found from tabs that closed before they saved. */
import { useCallback, useEffect, useState } from "react";
import type { ShopDocument } from "@/lib/commerce/shop-sections";
import { abandonedCopies, holdTab, removeDraftCopy, writeDraftCopy, type DraftCopy } from "@/lib/commerce/store-draft-copy";
import { sameDocument } from "./builder-saving";

/** `start`: the draft the builder opened with. `tidy`: a kept document as it would be saved. Both stay the same while the builder is open. */
export function useDraftCopies({ user, account, start, tidy }: { user: string | null; account: string; start: ShopDocument; tidy: (doc: ShopDocument) => ShopDocument }) {
  const [tab] = useState(() => `${Date.now().toString(36)}${crypto.getRandomValues(new Uint32Array(2)).join("")}`);
  const [found, setFound] = useState<DraftCopy[]>([]);
  useEffect(() => {
    if (!user) return;
    let off = false;
    const release = holdTab(tab);
    void abandonedCopies({ user, account }, tab).then((copies) => {
      if (off) return;
      setFound(copies.flatMap((copy) => {
        const doc = tidy(copy.doc);
        // It was saved after all.
        if (sameDocument(doc, start)) { removeDraftCopy(copy); return []; }
        return [{ ...copy, doc }];
      }));
    });
    return () => { off = true; release(); };
  }, [account, start, tab, tidy, user]);

  const keep = useCallback((version: number, doc: ShopDocument) => { if (user) writeDraftCopy({ user, account, tab, version, at: Date.now(), doc }); }, [account, tab, user]);
  const forget = useCallback(() => { if (user) removeDraftCopy({ user, account, tab }); }, [account, tab, user]);
  /** The offered copy is answered. After "Discard" an older one is offered, after "Restore" not before the next time. */
  const answer = (restored: boolean) => {
    if (found[0]) removeDraftCopy(found[0]);
    setFound(restored ? [] : found.slice(1));
  };
  return { found: found[0] ?? null, keep, forget, answer };
}
