import { workspaceLinkSlug } from '@/lib/account/slug';
import { WorkspaceLink } from '../workspace-link';

// /w/<slug>: a convenience entry into a workspace, never an access control. A malformed link name
// gets the same neutral card as an unknown one, without asking the server.
export default async function WorkspaceLinkPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <WorkspaceLink slug={workspaceLinkSlug(`/w/${slug.toLowerCase()}`)} />;
}
