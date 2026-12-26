import { Prisma } from '@prisma/client';

/**
 * For queries on message_templates: leaves out the product templates (backlog 75), which only a campaign sends. Every setting that
 * saves a template name for later uses it, so such a name is "not found" there instead of refused at each send.
 */
export const NOT_PRODUCT_TEMPLATE = Prisma.sql`template_kind NOT IN ('product','product_list','catalog')`;
