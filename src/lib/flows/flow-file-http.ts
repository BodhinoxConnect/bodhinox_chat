// Answers shared by the two routes of flow files (A06). `error` is the code: the screens have the texts.
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { ContractError } from '@/lib/data/contracts';
import { FLOW_FILE_LIMITS, FlowFileError } from './flow-file';
import { noStore } from './settings-http';

const refuse = (code: string, status: number, detail = {}) => NextResponse.json({ ...detail, error: code, code }, { status, headers: noStore });

export const flowFilesOff = () => refuse('not_available', 404);

/** `invalid`: the code for a body that is no JSON. Nothing of the body is logged. */
export function flowFileError(error: unknown, invalid: 'invalid_request' | 'invalid_file', maxBytes: number = FLOW_FILE_LIMITS.bytes): NextResponse {
  if (error instanceof FlowFileError) return refuse(error.code, error.status, error.detail);
  if (error instanceof ContractError) return error.status === 413 ? refuse('file_too_large', 413, { max_bytes: maxBytes }) : refuse(invalid, 400);
  return toErrorResponse(error);
}
