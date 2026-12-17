// GET /api/analytics/campaigns/combined?ids=<up to 20 campaign ids> or ?template=<template name>
// Several WhatsApp campaigns added together (v1.3-p, behind CAMPAIGN_FAILURE_TAG_ENABLED; 404 while it is off):
// totals, rates, unique contacts, failure reasons and one row per campaign (src/lib/broadcasts/combined-report.ts).
// Viewer and above; ids of another workspace, or of a number the member is not granted, are ignored.

import { combinedJson } from './_report';

export async function GET(request: Request) {
  return combinedJson(request);
}
