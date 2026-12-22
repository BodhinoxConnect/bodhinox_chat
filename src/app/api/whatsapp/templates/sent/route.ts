// GET /api/whatsapp/templates/sent?conversation=<id>|broadcast=<id>&name=<template>[&name=...] (any member)
//   { templates: display fields } for the templates of messages already sent, also when a template has since been archived,
//   marked for deletion or limited to another team (v3.1-d). Rules: src/lib/whatsapp/sent-templates.ts.
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { getT } from '@/lib/i18n/translate';
import { MAX_SENT_NAMES, readSentTemplates } from '@/lib/whatsapp/sent-templates';

export const runtime = 'nodejs';

const t = getT('Api.templates.organise');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const query = new URL(request.url).searchParams;
    const conversation = query.get('conversation'), broadcast = query.get('broadcast');
    const names = [...new Set(query.getAll('name'))];
    const id = conversation ?? broadcast ?? '';
    if ((conversation && broadcast) || !UUID.test(id) || !names.length || names.length > MAX_SENT_NAMES || names.some((name) => !name || name.length > 512))
      return NextResponse.json({ error: t('invalid') }, { status: 400 });
    const templates = await readSentTemplates(tenantOf(ctx), conversation ? { conversation: id } : { broadcast: id }, names);
    return NextResponse.json({ templates }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
