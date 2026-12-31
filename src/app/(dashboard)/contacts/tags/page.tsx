import { ContactTags } from '@/components/contacts/tags-page';
import { aiContactDetailsEnabled } from '@/lib/ai/contact-details-flag';

// Read per request: the switch is a runtime variable of the server.
export const dynamic = 'force-dynamic';

export default function ContactTagsPage() {
  return <ContactTags aiRemove={aiContactDetailsEnabled()} />;
}
