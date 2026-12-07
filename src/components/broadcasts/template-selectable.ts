// Which templates the campaign wizard lets a member pick: only APPROVED ones
// that a campaign may send (the server refuses the rest at send time too).

import type { MessageTemplate } from '@/types';
import { templateSendRefusal } from '@/lib/whatsapp/template-send-params';

export function campaignSelectable(tpl: Pick<MessageTemplate, 'status' | 'template_kind'>): boolean {
  return tpl.status === 'APPROVED' && templateSendRefusal(tpl, 'campaign') === null;
}
