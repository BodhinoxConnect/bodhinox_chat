import { Suspense } from 'react';
import { OpenByPhone } from '@/components/inbox/open-by-phone';

// /inbox/open?phone=… (v2.1-k): the link a CRM record carries. A client page, not a server redirect: the dashboard shell renders only its
// spinner on the server, and a member with only a refresh cookie has no server session until the browser refreshes it.
export default function OpenByPhonePage() {
  return (
    <Suspense>
      <OpenByPhone />
    </Suspense>
  );
}
