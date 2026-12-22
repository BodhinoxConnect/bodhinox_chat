import { notFound } from 'next/navigation';
import { FlowEditorPage } from '@/components/flows/flow-editor-page';
import { webchatFlowsEnabled } from '@/lib/webchat/config';

// Settings > Channels > Website chat > Flows > editor (left-e). Not found while WEBCHAT_FLOWS_ENABLED is off.
export const dynamic = 'force-dynamic';

export default async function WebchatFlowEditorPage({ params }: { params: Promise<{ id: string }> }) {
  if (!webchatFlowsEnabled()) notFound();
  const { id } = await params;
  return <FlowEditorPage channel="webchat" flowId={id} />;
}
