// Which templates the campaign wizard lets a member pick: only APPROVED ones
// that a campaign may send (the server refuses the rest at send time too).
// With `allowPending` (TEMPLATE_APPROVAL_AUTOSEND_ENABLED's browser mirror) also
// ones in review: that campaign waits and sends once Meta approves them.

import type { MessageTemplate } from '@/types';
import { templateSendRefusal } from '@/lib/whatsapp/template-send-params';

export function campaignSelectable(
  tpl: Pick<MessageTemplate, 'status' | 'template_kind'>,
  options: { allowPending?: boolean } = {},
): boolean {
  return (tpl.status === 'APPROVED' || (options.allowPending === true && tpl.status === 'PENDING')) && templateSendRefusal(tpl, 'campaign') === null;
}
