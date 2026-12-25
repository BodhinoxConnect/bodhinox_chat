import type { IDataObject, IHookFunctions, INodeType, INodeTypeDescription, IWebhookFunctions, IWebhookResponseData } from 'n8n-workflow';

import { call, dataOf } from './api';
import { verify } from './signature';

const EVENTS: [event: string, name: string, channels?: true][] = [
  ['appointment.booked', 'Appointment Booked'],
  ['broadcast.completed', 'Broadcast Completed'],
  ['contact.created', 'Contact Created'],
  ['contact.tag_added', 'Contact Tag Added'],
  ['conversation.assigned', 'Conversation Assigned', true],
  ['conversation.closed', 'Conversation Closed', true],
  ['conversation.created', 'Conversation Created', true],
  ['deal.created', 'Deal Created'],
  ['flow.completed', 'Flow Completed', true],
  ['form.submitted', 'Form Submitted'],
  ['message.received', 'Message Received', true],
  ['order.created', 'Order Created'],
  ['order.paid', 'Order Paid'],
  ['payment_link.paid', 'Payment Link Paid'],
];
const withChannels = EVENTS.filter(([, , channels]) => channels).map(([event]) => event);

const forget = (data: IDataObject) => {
  delete data.webhookId;
  delete data.secret;
};
const path = (id: unknown) => `/webhooks/${encodeURIComponent(String(id))}`;

export class BodhinoxConnectTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Bodhinox Connect Trigger',
    name: 'bodhinoxConnectTrigger',
    icon: 'file:bodhinox.svg',
    group: ['trigger'],
    version: 1,
    subtitle: '={{$parameter["event"]}}',
    description: 'Starts the workflow when something happens in Bodhinox Connect',
    defaults: { name: 'Bodhinox Connect Trigger' },
    inputs: [],
    outputs: ['main'],
    credentials: [{ name: 'bodhinoxConnectApi', required: true }],
    webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'webhook' }],
    properties: [
      {
        displayName: 'Event',
        name: 'event',
        type: 'options',
        required: true,
        default: 'message.received',
        options: EVENTS.map(([value, name]) => ({ name, value })),
      },
      {
        displayName: 'Channels',
        name: 'channels',
        type: 'multiOptions',
        default: ['whatsapp'],
        displayOptions: { show: { event: withChannels } },
        options: [
          { name: 'Instagram', value: 'instagram' },
          { name: 'WhatsApp', value: 'whatsapp' },
        ],
        description: 'Which conversations start the workflow',
      },
    ],
  };

  webhookMethods = {
    default: {
      async checkExists(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData('node');
        if (!data.webhookId || !data.secret) return false;
        const answer = await call(this, 'GET', path(data.webhookId));
        if (answer.statusCode === 404) {
          forget(data);
          return false;
        }
        const { url, events, is_active } = dataOf(answer);
        if (url === this.getNodeWebhookUrl('default') && is_active !== false && (events as string[]).includes(this.getNodeParameter('event') as string)) return true;
        // Set up for another address or event, or switched off after long failures: replaced by a new one.
        const gone = await call(this, 'DELETE', path(data.webhookId));
        if (gone.statusCode !== 404) dataOf(gone);
        forget(data);
        return false;
      },

      async create(this: IHookFunctions): Promise<boolean> {
        const event = this.getNodeParameter('event') as string;
        const channels = withChannels.includes(event) ? (this.getNodeParameter('channels', []) as string[]) : [];
        const { id, secret } = dataOf(await call(this, 'POST', '/webhooks', {
          body: { url: this.getNodeWebhookUrl('default'), events: [event], ...(channels.length ? { channels } : {}) },
        }));
        // The API shows the signing secret this once. It stays in this workflow's own data.
        Object.assign(this.getWorkflowStaticData('node'), { webhookId: id, secret });
        return true;
      },

      async delete(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData('node');
        if (!data.webhookId) return true;
        const answer = await call(this, 'DELETE', path(data.webhookId));
        if (answer.statusCode >= 400 && answer.statusCode !== 404) return false;
        forget(data);
        return true;
      },
    },
  };

  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const request = this.getRequestObject() as unknown as { rawBody?: Buffer; readRawBody?: () => Promise<void> };
    if (!request.rawBody) await request.readRawBody?.();
    const { secret } = this.getWorkflowStaticData('node');
    if (!request.rawBody || !verify(secret, this.getHeaderData()['x-wacrm-signature'], request.rawBody)) {
      this.getResponseObject().status(401).send('Invalid signature').end();
      return { noWebhookResponse: true };
    }
    const { id, event, occurred_at, channel, data } = this.getBodyData();
    // The event's own fields win (an order's `occurred_at` is the order's time); only `id` is the delivery's, for deduping.
    const json = { event, occurred_at, event_occurred_at: occurred_at, ...(channel ? { channel } : {}), ...(data as IDataObject), id };
    return { workflowData: [[{ json }]] };
  }
}
