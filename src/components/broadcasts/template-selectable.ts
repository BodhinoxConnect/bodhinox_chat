// Which templates the campaign wizard lets a member pick: only APPROVED ones
// that a campaign may send (the server refuses the rest at send time too).
// With `allowPending` (TEMPLATE_APPROVAL_AUTOSEND_ENABLED's browser mirror) also
// ones in review: that campaign waits and sends once Meta approves them. With `products` (PRODUCT_TEMPLATES_ENABLED) also approved
// product templates (backlog 75).

import type { MessageTemplate } from '@/types';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';
import { templateSendRefusal } from '@/lib/whatsapp/template-send-params';

export function campaignSelectable(
  tpl: Pick<MessageTemplate, 'status' | 'template_kind'>,
  options: { allowPending?: boolean; products?: boolean } = {},
): boolean {
  const pending = options.allowPending === true && tpl.status === 'PENDING' && !isProductTemplateKind(tpl.template_kind);
  return (tpl.status === 'APPROVED' || pending) && templateSendRefusal(tpl, 'campaign', { products: options.products }) === null;
}
