import type { IAuthenticateGeneric, ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow';

export class BodhinoxConnectApi implements ICredentialType {
  name = 'bodhinoxConnectApi';

  displayName = 'Bodhinox Connect API';

  properties: INodeProperties[] = [
    {
      displayName: 'API Key',
      name: 'apiKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      description:
        'An admin creates it in Bodhinox Connect under Settings > API keys, with the scopes contacts:read, contacts:write, messages:send, webhooks:manage, templates:read and flows:read',
    },
    {
      displayName: 'Address',
      name: 'baseUrl',
      type: 'string',
      default: 'https://app.bodhinoxconnect.in',
      required: true,
      description: 'Where you sign in to Bodhinox Connect. The key is sent to this address.',
    },
  ];

  authenticate: IAuthenticateGeneric = {
    type: 'generic',
    properties: { headers: { Authorization: '=Bearer {{$credentials.apiKey}}' } },
  };

  test: ICredentialTestRequest = {
    request: { baseURL: '={{$credentials.baseUrl.replace(/\\/+$/, "")}}', url: '/api/v1/me' },
  };
}
