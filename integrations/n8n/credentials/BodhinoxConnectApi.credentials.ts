import type { IAuthenticate, ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow';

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
      description: 'Where you sign in to Bodhinox Connect. It must start with https://, because the key is sent to this address.',
    },
  ];

  /** Every request of the nodes and the credential's own test come through here, so the key never leaves over http. */
  authenticate: IAuthenticate = async ({ apiKey, baseUrl }, request) => {
    if (!/^https:\/\//i.test(String(baseUrl))) throw new Error('The address of Bodhinox Connect must start with https://');
    return { ...request, headers: { ...request.headers, Authorization: `Bearer ${String(apiKey)}` } };
  };

  test: ICredentialTestRequest = {
    request: { baseURL: '={{$credentials.baseUrl.replace(/\\/+$/, "")}}', url: '/api/v1/me' },
  };
}
