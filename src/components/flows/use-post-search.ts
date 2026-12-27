'use client';

// A06 (130): the Automation list's search by an Instagram post link. Each connected account is asked for the post
// (GET /api/instagram/accounts/{id}/media?link=, agent and up); an account with a fault is named, the others still count.
import { useEffect, useState } from 'react';

import type { PostHit } from '@/components/automation/automation-items';
import { authFetch } from '@/lib/auth/client';

export interface PostSearchAccount { id: string; label: string }
export interface PostSearch { hits: PostHit[]; failed: string[]; asked: number }

/** Every account's answer. A post both accounts of a joint post show is found twice. */
export async function searchPost(link: string, accounts: readonly PostSearchAccount[], fetcher: typeof authFetch = authFetch): Promise<PostSearch> {
  const answers = await Promise.all(accounts.map(async (account) => {
    try {
      const res = await fetcher(`/api/instagram/accounts/${encodeURIComponent(account.id)}/media?link=${encodeURIComponent(link)}`, { cache: 'no-store' });
      if (!res.ok) return account.label;
      const { post } = (await res.json()) as { post?: { id: string } | null };
      return post ? { accountId: account.id, postId: post.id } : null;
    } catch {
      return account.label;
    }
  }));
  return {
    hits: answers.filter((answer): answer is PostHit => answer !== null && typeof answer !== 'string'),
    failed: answers.filter((answer) => typeof answer === 'string'), asked: accounts.length,
  };
}

/** Null without a link, and while the answer is on its way. Asked once typing has stopped: each search reads up to 8 pages. */
export function usePostSearch(link: string | null, accounts: readonly PostSearchAccount[]): PostSearch | null {
  const [found, setFound] = useState<{ key: string; result: PostSearch } | null>(null);
  const key = link === null ? null : JSON.stringify([link, accounts.map(({ id, label }) => ({ id, label }))]);
  useEffect(() => {
    if (key === null) return;
    let live = true;
    const [wanted, list] = JSON.parse(key) as [string, PostSearchAccount[]];
    const timer = setTimeout(() => {
      void searchPost(wanted, list).then((result) => { if (live) setFound({ key, result }); });
    }, 500);
    return () => { live = false; clearTimeout(timer); };
  }, [key]);
  return found && found.key === key ? found.result : null;
}
