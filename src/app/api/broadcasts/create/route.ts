import { NextResponse } from 'next/server';
import { requireSession, assertMutation } from '@/lib/auth/session';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { toErrorResponse } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { createCampaign, CAMPAIGN_LIMITS } from '@/lib/broadcasts/create-campaign';
import { fallbackErrorResponse } from '@/lib/fallback/save';
import { MARKETING_OFF } from '@/lib/contacts/marketing-off';
import { campaignTemplateRefusal } from '@/lib/whatsapp/template-team-gate-http';

export const runtime='nodejs';
async function readBody(request:Request):Promise<unknown>{
  if(!request.headers.get('content-type')?.includes('application/json'))throw new AuthError('JSON content required',400);
  const reader=request.body?.getReader();if(!reader)throw new AuthError('Campaign body required',400);
  const chunks:Uint8Array[]=[];let bytes=0;
  for(;;){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.byteLength;
    if(bytes>CAMPAIGN_LIMITS.bodyBytes){await reader.cancel();throw new AuthError('Campaign request is too large',413);}
    chunks.push(chunk.value);
  }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new AuthError('Invalid JSON campaign body',400);}
}
export async function POST(request:Request){
  try{
    const session=await requireSession(request);
    if(!hasMinRole(session.role,'agent'))throw new ForbiddenError('Campaign creation requires an agent role');
    await assertMutation(request,session);
    await requirePermission({accountId:session.accountId,userId:session.userId,role:session.role},'campaigns.send');
    const scope={accountId:session.accountId,userId:session.userId,role:session.role};
    const body=await readBody(request);
    // v3.1-d: a template limited to other teams, or being deleted, starts no campaign (version B of an A/B test too).
    const refused=await campaignTemplateRefusal(scope,body);
    if(refused)return refused;
    const result=await createCampaign(scope,body);
    // A repeated request id answers 200 with the campaign it already created (same body as the first 202).
    return NextResponse.json({id:result.id},{status:result.duplicate?200:202,headers:{'Cache-Control':'no-store'}});
  }catch(error){
    // S10b: with its code, so the phone app can say it in its own words.
    if(error instanceof AuthError&&error.code===MARKETING_OFF)return NextResponse.json({error:error.message,code:error.code},{status:error.status});
    return fallbackErrorResponse(error)??toErrorResponse(error);
  }
}
