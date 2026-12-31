import { notFound } from 'next/navigation';
import { FlowEditorPage } from '@/components/flows/flow-editor-page';
import { messengerAutomationEnabled } from '@/lib/messenger/config';

// Settings > Channels > Messenger > Flows > editor (v2.3-g). Not found while MESSENGER_AUTOMATION_ENABLED is off.
export const dynamic = 'force-dynamic';

export default async function MessengerFlowEditorPage({ params }: { params: Promise<{ id: string }> }) {
  if (!messengerAutomationEnabled()) notFound();
  const { id } = await params;
  return <FlowEditorPage channel="messenger" flowId={id} />;
}
