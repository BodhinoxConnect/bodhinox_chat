// Answers shared by the routes of the flow settings (A06). `error` is the code: the screens have the texts.
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { ContractError } from '@/lib/data/contracts';
import { FlowSettingsError } from './settings';

export const noStore = { 'Cache-Control': 'private, no-store' };
const refuse = (code: string, status: number, extra = {}) => NextResponse.json({ error: code, code, ...extra }, { status, headers: noStore });

/** While FLOW_MANAGE_TOOLS_ENABLED is off. */
export const flowToolsOff = () => refuse('not_available', 404);

export function flowSettingsError(error: unknown): NextResponse {
  if (error instanceof FlowSettingsError) return refuse(error.code, error.status, error.flowOrder ? { flow_order: error.flowOrder } : {});
  if (error instanceof ContractError) return error.status === 413 ? refuse('too_large', 413) : refuse('invalid_settings', 400);
  return toErrorResponse(error);
}
