import { Suspense } from 'react';
import { InstagramPostsView } from '@/components/instagram/posts/posts-page';
import { PageLoading } from '@/components/ui/page-loading';

// Instagram > Posts (v3.3-d). useSearchParams (the ?post= link of an alert) needs the Suspense boundary in the production build.
export default function InstagramPostsPage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <InstagramPostsView />
    </Suspense>
  );
}
