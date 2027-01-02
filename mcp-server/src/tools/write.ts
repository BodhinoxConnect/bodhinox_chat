// ============================================================
// Write tools — registered only when WACRM_ENABLE_WRITES is set.
//
// These change data or send a WhatsApp message. They are gated so a
// read-only deployment never exposes them to the model at all. (The
// API key's scopes are still enforced server-side; a call without the
// right scope returns a clean `forbidden` error.)
// ============================================================

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WacrmClient } from '../client.js';
import { confirmationField, handle, jsonResult } from './shared.js';

const templateSchema = z
  .object({
    name: z.string().describe('Meta-approved template name.'),
    language: z.string().describe('Template language code, e.g. "en_US".'),
    params: z
      .array(z.string())
      .optional()
      .describe('Positional body variables, in order.'),
  })
  .describe('Template payload — required when type is "template".');

/** The same for prepare_message and send_message, so that both send the same request. */
const messageFields = {
  to: z.string().describe('Recipient phone number in E.164 format, e.g. +14155550123.'),
  type: z
    .enum(['text', 'template', 'image', 'video', 'document', 'audio'])
    .default('text')
    .describe('Message type. Defaults to "text".'),
  text: z
    .string()
    .optional()
    .describe('Message body for "text", or the caption for a media type.'),
  media_url: z
    .string()
    .url()
    .optional()
    .describe('Publicly reachable URL of the media file (required for media types).'),
  filename: z.string().optional().describe('File name for a "document" send.'),
  template: templateSchema.optional(),
  reply_to_message_id: z
    .string()
    .optional()
    .describe('Optional id of a message in the same conversation to reply to.'),
};

export function registerWriteTools(server: McpServer, client: WacrmClient): void {
  server.registerTool(
    'prepare_message',
    {
      title: 'Prepare WhatsApp message',
      description:
        'Show exactly what send_message would send, to whom and from which number, without sending anything. Returns a preview and a one-time confirmation that is valid for 10 minutes. Show the preview to the user; only after they agree, call send_message with the same arguments plus the confirmation. Needed when whoami shows the access_level "send"; with the level "prepare" you can preview but never send. An error "not_found" means this instance has no prepare step.',
      inputSchema: messageFields,
      annotations: { title: 'Prepare WhatsApp message', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    handle(async (args) => jsonResult(await client.prepareMessage(args))),
  );

  server.registerTool(
    'send_message',
    {
      title: 'Send WhatsApp message',
      description:
        'Send a WhatsApp message to a phone number (E.164, e.g. +14155550123). The contact and conversation are found-or-created automatically. Use type "text" for a free-form message (only valid inside the 24-hour customer-service window), or "template" to send an approved template (required to open a new conversation). Media types (image/video/document/audio) require a media_url. This sends a real message to a real person — confirm the recipient and content with the user before calling. Call prepare_message first and pass its confirmation: a key with an access level is refused without it. Never repeat a send that ended in "delivery_uncertain" or "confirmation_used".',
      inputSchema: {
        ...messageFields,
        confirmation: confirmationField,
      },
      annotations: { title: 'Send WhatsApp message', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.sendMessage(args))),
  );

  server.registerTool(
    'create_contact',
    {
      title: 'Create contact',
      description:
        'Create a contact by phone number (E.164, required). Find-or-create: if a contact with that phone already exists it is returned unchanged. Optional: name, email, company, and tags (tag names, created if missing). Refused for a key whose access_level is "read" or "prepare".',
      inputSchema: {
        phone: z.string().describe('Phone number in E.164 format, e.g. +14155550123.'),
        name: z.string().optional(),
        email: z.string().email().optional(),
        company: z.string().optional(),
        tags: z.array(z.string()).optional().describe('Tag names; created if they do not exist.'),
      },
      annotations: { title: 'Create contact', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.createContact(args))),
  );

  server.registerTool(
    'update_contact',
    {
      title: 'Update contact',
      description:
        'Update an existing contact. Only the fields you pass are changed. Pass tags (an array of tag names) to replace the contact’s tags entirely. Refused for a key whose access_level is "read" or "prepare".',
      inputSchema: {
        id: z.string().describe('Contact id.'),
        name: z.string().optional(),
        email: z.string().email().optional(),
        company: z.string().optional(),
        tags: z.array(z.string()).optional().describe('Replaces the contact’s tags.'),
      },
      annotations: { title: 'Update contact', readOnlyHint: false, openWorldHint: true },
    },
    handle(async ({ id, ...body }) => jsonResult(await client.updateContact(id, body))),
  );
}
