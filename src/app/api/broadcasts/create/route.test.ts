import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError } from '@/lib/auth/errors';

const h=vi.hoisted(()=>({session:vi.fn(),mutation:vi.fn(),create:vi.fn()}));
vi.mock('@/lib/auth/session',()=>({requireSession:h.session,assertMutation:h.mutation}));
vi.mock('@/lib/broadcasts/create-campaign',()=>({createCampaign:h.create,CAMPAIGN_LIMITS:{bodyBytes:1024*1024}}));
// Feature permissions are covered in src/lib/auth/permissions.test.ts; allowed here unless a test says otherwise.
const permission=vi.hoisted(()=>vi.fn<(...args:unknown[])=>Promise<void>>(async()=>undefined));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: permission }));
// v3.1-d: the team limit; its own rules are in template-team-gate.test.ts.
const gate=vi.hoisted(()=>vi.fn<(...args:unknown[])=>Promise<'team'|'deleting'|null>>(async()=>null));
vi.mock('@/lib/whatsapp/template-team-gate',async(importOriginal)=>({...(await importOriginal<typeof import('@/lib/whatsapp/template-team-gate')>()),templateSendRefusalFor:gate}));
import { POST } from './route';
const accountId=randomUUID(),userId=randomUUID(),id=randomUUID();
const input={name:'Campaign',templateId:randomUUID(),audience:{type:'all'},variables:{}};
const request=(body:unknown=input)=>new Request('http://localhost/api/broadcasts/create',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});

describe('POST /api/broadcasts/create',()=>{
  beforeEach(()=>{vi.clearAllMocks();h.session.mockResolvedValue({accountId,userId,role:'agent'});h.mutation.mockResolvedValue(undefined);h.create.mockResolvedValue({id});});
  it('uses authenticated tenant scope and returns the queued campaign identity',async()=>{
    const req=request();const response=await POST(req);
    expect(response.status).toBe(202);expect(await response.json()).toEqual({id});
    expect(h.mutation).toHaveBeenCalledWith(req,expect.objectContaining({accountId,userId}));
    expect(h.create).toHaveBeenCalledWith({accountId,userId,role:'agent'},input);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
  it('passes version B of an A/B test through, behind the same role and CSRF checks',async()=>{
    const body={...input,abTest:{templateId:randomUUID(),variables:{}}};
    expect((await POST(request(body))).status).toBe(202);
    expect(h.create).toHaveBeenCalledWith({accountId,userId,role:'agent'},body);
    h.create.mockClear();
    h.session.mockResolvedValueOnce({accountId,userId,role:'viewer'});
    expect((await POST(request(body))).status).toBe(403);
    h.mutation.mockRejectedValueOnce(new AuthError('Invalid CSRF proof',403));
    expect((await POST(request(body))).status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
  });
  it('lets a role without the campaign permission choose nobody for the replies (backlog 71)',async()=>{
    permission.mockRejectedValueOnce(new AuthError('This feature is turned off for your role',403));
    expect((await POST(request({...input,replies:{mode:'direct',assignTo:{mode:'member',user_id:userId}}}))).status).toBe(403);
    expect(permission).toHaveBeenCalledWith({accountId,userId,role:'agent'},'campaigns.send');
    expect(h.create).not.toHaveBeenCalled();
  });
  it('refuses a template limited to other teams or being deleted, also as version B, and creates nothing',async()=>{
    const b=randomUUID();
    gate.mockResolvedValueOnce('team');
    const first=await POST(request());
    expect(first.status).toBe(403);expect((await first.json()).code).toBe('template_team_restricted');
    gate.mockResolvedValueOnce(null).mockResolvedValueOnce('deleting');
    const second=await POST(request({...input,abTest:{templateId:b,variables:{}}}));
    expect(second.status).toBe(409);expect((await second.json()).code).toBe('template_being_deleted');
    expect(gate).toHaveBeenLastCalledWith({accountId,userId,role:'agent'},{id:b});
    expect(h.create).not.toHaveBeenCalled();
  });
  it('answers a repeated client request id with 200 and the same body as the first create',async()=>{
    h.create.mockResolvedValueOnce({id,duplicate:true});
    const response=await POST(request({...input,clientRequestId:randomUUID()}));
    expect(response.status).toBe(200);expect(await response.json()).toEqual({id});
  });
  it('rejects viewer identity and CSRF failure before campaign creation',async()=>{
    h.session.mockResolvedValueOnce({accountId,userId,role:'viewer'});
    expect((await POST(request())).status).toBe(403);expect(h.create).not.toHaveBeenCalled();
    h.mutation.mockRejectedValueOnce(new AuthError('Invalid CSRF proof',403));
    expect((await POST(request())).status).toBe(403);expect(h.create).not.toHaveBeenCalled();
  });
  it('bounds actual streamed input and rejects malformed JSON',async()=>{
    const malformed=new Request('http://localhost/api/broadcasts/create',{method:'POST',headers:{'Content-Type':'application/json'},body:'{'});
    expect((await POST(malformed)).status).toBe(400);
    expect((await POST(request({extra:'x'.repeat(1024*1024)}))).status).toBe(413);
    expect(h.create).not.toHaveBeenCalled();
  });
});
