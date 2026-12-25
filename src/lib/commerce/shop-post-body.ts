import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { StoreError } from './store-settings';

/** An article is at most 30,000 characters (POST_BOUNDS), of up to 4 bytes each; leave room for the other fields and JSON's own signs. */
export const POST_BODY_BYTES = 200_000;

/** The JSON body of a create or a save; null when it is not JSON, refused at its text when it is too large. */
export async function readPostBody(request: Request): Promise<unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(await readBoundedBody(request, POST_BODY_BYTES)));
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new StoreError('invalid', { field: 'body' });
    return null;
  }
}
