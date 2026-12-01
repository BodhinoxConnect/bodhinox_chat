import { NoWorkspaceAccess } from './workspace-link';

/** /w without a link name: the same neutral card as an unknown link. */
export default function WorkspaceLinkIndexPage() {
  return <NoWorkspaceAccess />;
}
