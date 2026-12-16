import type {
  IDataObject, IExecuteSingleFunctions, IHttpRequestOptions, ILoadOptionsFunctions, IN8nHttpFullResponse, INodeExecutionData,
  INodeProperties, INodePropertyOptions, INodeType, INodeTypeDescription,
} from 'n8n-workflow';

import { call, choices, dataOf, type ApiAnswer } from './api';

const answerData = { postReceive: [{ type: 'rootProperty' as const, properties: { property: 'data' } }] };
/** A field as text: an expression such as {{ $json.phone }} can give a number, and the API takes text only. */
const asText = (name: string) => `={{String($parameter["${name}"] ?? "")}}`;
const optionalText = (name: string) => `={{String($parameter["${name}"] ?? "") || undefined}}`;
const contactUrl = (rest: string) => `=/contacts/{{encodeURIComponent($parameter["contactId"])}}${rest}`;

/** POST /contacts answers 200 with the contact unchanged when the number was already there; then the details are saved. */
export async function updateExisting(this: IExecuteSingleFunctions, _items: INodeExecutionData[], response: IN8nHttpFullResponse): Promise<INodeExecutionData[]> {
  const contact = dataOf(response as unknown as ApiAnswer);
  const details: IDataObject = {};
  for (const key of ['name', 'email', 'company']) {
    const value = String(this.getNodeParameter(key, '') ?? '');
    if (value) details[key] = value;
  }
  if (response.statusCode !== 200 || !Object.keys(details).length) return [{ json: contact }];
  return [{ json: dataOf(await call(this, 'PATCH', `/contacts/${encodeURIComponent(String(contact.id))}`, { body: details })) }];
}

/** An unknown number is no result, not an error. */
export async function foundContact(this: IExecuteSingleFunctions, _items: INodeExecutionData[], response: IN8nHttpFullResponse): Promise<INodeExecutionData[]> {
  return response.statusCode === 404 ? [] : [{ json: dataOf(response as unknown as ApiAnswer) }];
}

export async function addIdempotencyKey(this: IExecuteSingleFunctions, request: IHttpRequestOptions): Promise<IHttpRequestOptions> {
  const key = this.getNodeParameter('idempotencyKey', '') as string;
  return key ? { ...request, headers: { ...request.headers, 'Idempotency-Key': key } } : request;
}

/**
 * The template's values as text. `$parameter["templateValues"]` in a routing expression resolves an expression only when it
 * is the whole field, so an expression in one item of the list would be sent as written; getNodeParameter resolves each.
 */
export async function addTemplateValues(this: IExecuteSingleFunctions, request: IHttpRequestOptions): Promise<IHttpRequestOptions> {
  const values = ([] as unknown[]).concat(this.getNodeParameter('templateValues', []) ?? []);
  const body = request.body as IDataObject;
  return { ...request, body: { ...body, template: { ...(body.template as IDataObject), params: values.map((value) => String(value ?? '')) } } };
}

const operations = (resource: string, options: INodePropertyOptions[]): INodeProperties => ({
  displayName: 'Operation',
  name: 'operation',
  type: 'options',
  noDataExpression: true,
  displayOptions: { show: { resource: [resource] } },
  options,
  default: options[0].value,
});

const field = (operation: string[], property: INodeProperties): INodeProperties => ({ ...property, displayOptions: { show: { operation } } });
const phone = (name: string, displayName: string): INodeProperties => ({
  displayName, name, type: 'string', required: true, default: '', placeholder: '+15550100000', description: 'With + and the country code',
});

export class BodhinoxConnect implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Bodhinox Connect',
    name: 'bodhinoxConnect',
    icon: 'file:bodhinox.svg',
    group: ['transform'],
    version: 1,
    subtitle: '={{$parameter["operation"]}}',
    description: 'Send WhatsApp messages and work with contacts and flows in Bodhinox Connect',
    defaults: { name: 'Bodhinox Connect' },
    inputs: ['main'],
    outputs: ['main'],
    credentials: [{ name: 'bodhinoxConnectApi', required: true }],
    requestDefaults: { baseURL: '={{$credentials.baseUrl.replace(/\\/+$/, "")}}/api/v1', json: true },
    properties: [
      {
        displayName: 'Resource',
        name: 'resource',
        type: 'options',
        noDataExpression: true,
        options: [
          { name: 'Contact', value: 'contact' },
          { name: 'Flow', value: 'flow' },
          { name: 'Message', value: 'message' },
        ],
        default: 'message',
      },
      operations('message', [
        {
          name: 'Send WhatsApp Message', value: 'send_message', action: 'Send WhatsApp message',
          description: 'Send a text to a contact who wrote to you in the last 24 hours',
          routing: {
            request: { method: 'POST', url: '/messages', body: { to: asText('to'), type: 'text', text: asText('text') } },
            output: answerData,
          },
        },
        {
          name: 'Send WhatsApp Template Message', value: 'send_template', action: 'Send WhatsApp template message',
          description: 'Send an approved message template',
          routing: {
            request: {
              method: 'POST',
              url: '/messages',
              body: {
                to: asText('to'),
                type: 'template',
                template: {
                  name: '={{$parameter["template"].split("|")[0]}}',
                  language: '={{$parameter["template"].split("|")[1] || undefined}}',
                },
              },
            },
            send: { preSend: [addTemplateValues] },
            output: answerData,
          },
        },
      ]),
      operations('contact', [
        {
          name: 'Create or Update Contact', value: 'create_contact', action: 'Create or update contact',
          description: 'Create a contact, or update the one with this phone number',
          routing: {
            request: {
              method: 'POST',
              url: '/contacts',
              body: {
                phone: asText('phone'),
                name: optionalText('name'),
                email: optionalText('email'),
                company: optionalText('company'),
              },
            },
            output: { postReceive: [updateExisting] },
          },
        },
        {
          name: 'Add Tags to Contact', value: 'add_tags', action: 'Add tags to contact',
          description: 'Add tags and keep the other tags; a missing tag is created',
          routing: { request: { method: 'POST', url: contactUrl('/tags'), body: { tags: '={{[].concat($parameter["tags"]).map(String)}}' } }, output: answerData },
        },
        {
          name: 'Remove Tags From Contact', value: 'remove_tags', action: 'Remove tags from contact',
          description: 'Remove tags and keep the other tags',
          routing: { request: { method: 'DELETE', url: contactUrl('/tags'), body: { tags: '={{[].concat($parameter["tags"]).map(String)}}' } }, output: answerData },
        },
        {
          name: 'Find Contact by Phone', value: 'find_contact', action: 'Find contact by phone',
          description: 'Find a contact by exact phone number',
          routing: {
            request: { method: 'POST', url: '/contacts/lookup', body: { phone: asText('phone') }, ignoreHttpStatusErrors: true },
            output: { postReceive: [foundContact] },
          },
        },
      ]),
      operations('flow', [
        {
          name: 'Start Flow for Contact', value: 'start_flow', action: 'Start flow for contact',
          description: "Start an active flow in the contact's latest conversation",
          routing: {
            request: { method: 'POST', url: contactUrl('/flows'), body: { flow_id: '={{$parameter["flowId"]}}' } },
            send: { preSend: [addIdempotencyKey] },
            output: answerData,
          },
        },
      ]),
      field(['send_message', 'send_template'], phone('to', 'To')),
      field(['send_message'], { displayName: 'Message', name: 'text', type: 'string', typeOptions: { rows: 4 }, required: true, default: '' }),
      field(['send_template'], {
        displayName: 'Template Name or ID', name: 'template', type: 'options', typeOptions: { loadOptionsMethod: 'getTemplates' }, required: true, default: '',
        description: 'Only approved templates are listed. Choose from the list, or give "name|language" using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
      }),
      field(['send_template'], {
        displayName: 'Template Values', name: 'templateValues', type: 'string', typeOptions: { multipleValues: true, multipleValueButtonText: 'Add Value' }, default: [],
        description: "One value for each numbered placeholder in the template's text, in that order",
      }),
      field(['create_contact', 'find_contact'], phone('phone', 'Phone')),
      field(['create_contact'], { displayName: 'Name', name: 'name', type: 'string', default: '' }),
      field(['create_contact'], { displayName: 'Email', name: 'email', type: 'string', placeholder: 'name@email.com', default: '' }),
      field(['create_contact'], { displayName: 'Company', name: 'company', type: 'string', default: '' }),
      field(['add_tags', 'remove_tags', 'start_flow'], {
        displayName: 'Contact ID', name: 'contactId', type: 'string', required: true, default: '', description: 'From a trigger or from Find Contact by Phone',
      }),
      field(['add_tags', 'remove_tags'], {
        displayName: 'Tag Names or IDs', name: 'tags', type: 'multiOptions', typeOptions: { loadOptionsMethod: 'getTags' }, required: true, default: [],
        description: 'Choose from the list, or give a list of tag names using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
      }),
      field(['start_flow'], {
        displayName: 'Flow Name or ID', name: 'flowId', type: 'options', typeOptions: { loadOptionsMethod: 'getFlows' }, required: true, default: '',
        description: 'Only active flows are listed. Choose from the list, or give an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
      }),
      field(['start_flow'], {
        displayName: 'Idempotency Key', name: 'idempotencyKey', type: 'string', default: '',
        description: 'Starts with the same key count once, for example an order number',
      }),
    ],
  };

  methods = {
    loadOptions: {
      // The API matches tags by name, so the name is the value.
      getTags(this: ILoadOptionsFunctions) {
        return choices(this, '/tags', {}, ({ name }) => ({ name: String(name), value: String(name) }));
      },
      getFlows(this: ILoadOptionsFunctions) {
        return choices(this, '/flows', { status: 'active' }, ({ id, name }) => ({ name: String(name), value: String(id) }));
      },
      getTemplates(this: ILoadOptionsFunctions) {
        return choices(this, '/templates', { status: 'APPROVED' },
          ({ name, language }) => ({ name: language ? `${name} (${language})` : String(name), value: `${name}|${language ?? ''}` }));
      },
    },
  };
}
