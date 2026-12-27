'use client';

// A06 (130): the Automation list's search by an Instagram post link. Each connected account is asked for the post and the
// flows that listen on it (GET /api/instagram/accounts/{id}/media?link=, agent and up). The server works those out from what
// is live, so nothing here reads a draft. An account with a fault is named, the others still count.
import { useCallback, useEffect, useState } from 'react';

import { authFetch } from '@/lib/auth/client';
import type { PostFlow } from '@/lib/instagram/comment-flows';

export interface PostSearchAccount { id: string; label: string }
export interface PostSearch {
  /** Whether an account has the post. */
  found: boolean;
  /** The flows that listen on it, by id: chosen for this post, or running on every post. */
  flows: Record<string, PostFlow['fit']>;
  /** Accounts that could not be searched, and those over the limit of searches a minute. */
  failed: PostSearchAccount[];
  busy: PostSearchAccount[];
  asked: number;
}

/** Asks these accounts and adds their answers to `before`, an earlier answer of the others. A joint post is found on both. */
export async function searchPost(link: string, accounts: readonly PostSearchAccount[], before?: PostSearch, fetcher: typeof authFetch = authFetch): Promise<PostSearch> {
  const result: PostSearch = { found: before?.found ?? false, flows: { ...before?.flows }, failed: [], busy: [], asked: before?.asked ?? accounts.length };
  await Promise.all(accounts.map(async (account) => {
    try {
      const res = await fetcher(`/api/instagram/accounts/${encodeURIComponent(account.id)}/media?link=${encodeURIComponent(link)}`, { cache: 'no-store' });
      if (!res.ok) { (res.status === 429 ? result.busy : result.failed).push(account); return; }
      const { post, flows } = (await res.json()) as { post?: { id: string } | null; flows?: PostFlow[] };
      if (!post) return;
      result.found = true;
      for (const { id, fit } of flows ?? []) if (result.flows[id] !== 'chosen') result.flows[id] = fit;
    } catch {
      result.failed.push(account);
    }
  }));
  return result;
}

/**
 * `search` is null without a link, and while the answer is on its way. Asked once typing has stopped: each search reads up to 8
 * pages. `accounts` is null while they are not known. `retry` asks only the accounts that did not answer.
 */
export function usePostSearch(link: string | null, accounts: readonly PostSearchAccount[] | null): { search: PostSearch | null; retry: () => void } {
  const [found, setFound] = useState<{ key: string; result: PostSearch; asking?: boolean } | null>(null);
  const key = link === null || !accounts ? null : JSON.stringify([link, accounts.map(({ id, label }) => ({ id, label }))]);
  useEffect(() => {
    if (key === null) return;
    let live = true;
    const [wanted, list] = JSON.parse(key) as [string, PostSearchAccount[]];
    const timer = setTimeout(() => {
      void searchPost(wanted, list).then((result) => { if (live) setFound({ key, result }); });
    }, 500);
    return () => { live = false; clearTimeout(timer); };
  }, [key]);
  const retry = useCallback(() => {
    if (!found || found.asking || link === null) return;
    const { key: asked, result } = found;
    setFound({ ...found, asking: true });
    void searchPost(link, [...result.failed, ...result.busy], result).then((next) => setFound((now) => (now?.key === asked ? { key: asked, result: next } : now)));
  }, [found, link]);
  return { search: found && found.key === key && !found.asking ? found.result : null, retry };
}
