import type {
  IDataObject, IExecuteSingleFunctions, IHookFunctions, IHttpRequestMethods, ILoadOptionsFunctions, INodePropertyOptions,
} from 'n8n-workflow';

type Context = IHookFunctions | ILoadOptionsFunctions | IExecuteSingleFunctions;
export interface ApiAnswer { statusCode: number; body: IDataObject }

/** One API call with the node's credential. An error status is answered, not thrown, so a caller can read a 404. */
export async function call(ctx: Context, method: IHttpRequestMethods, path: string, more: { body?: IDataObject; qs?: IDataObject } = {}): Promise<ApiAnswer> {
  const { baseUrl } = await ctx.getCredentials('bodhinoxConnectApi');
  return (await ctx.helpers.httpRequestWithAuthentication.call(ctx, 'bodhinoxConnectApi', {
    method,
    url: `${String(baseUrl).replace(/\/+$/, '')}/api/v1${path}`,
    json: true,
    returnFullResponse: true,
    ignoreHttpStatusErrors: true,
    ...more,
  })) as ApiAnswer;
}

/** What is under `data`, or an error with the API's own message. */
export function dataOf({ statusCode, body }: ApiAnswer): IDataObject {
  if (statusCode < 400) return body.data as IDataObject;
  const error = body && typeof body === 'object' ? (body.error as IDataObject | undefined) : undefined;
  throw new Error(String(error?.message ?? `Bodhinox Connect answered ${statusCode}`));
}

/** Every row of a list as dropdown choices. */
export async function choices(ctx: ILoadOptionsFunctions, path: string, qs: IDataObject, toChoice: (row: IDataObject) => INodePropertyOptions): Promise<INodePropertyOptions[]> {
  const out: INodePropertyOptions[] = [];
  let cursor: string | undefined;
  do {
    const answer = await call(ctx, 'GET', path, { qs: { ...qs, limit: 100, ...(cursor ? { cursor } : {}) } });
    out.push(...(dataOf(answer) as unknown as IDataObject[]).map(toChoice));
    cursor = ((answer.body.meta as IDataObject | undefined)?.next_cursor as string | null) ?? undefined;
  } while (cursor && out.length < 1000);
  return out;
}
