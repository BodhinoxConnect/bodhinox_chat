import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { getOpenRouterCatalogue } from '@/lib/ai/openrouter-catalogue'
import { aiDeploymentEnabled } from '@/lib/ai/gate'

/**
 * OpenRouter's public text models with prices (USD per million tokens), for
 * the model picker. Admins only. No account key is sent to the catalogue; it
 * is cached on the server for an hour (src/lib/ai/openrouter-catalogue.ts).
 */
export async function GET() {
  try {
    await requireRole('admin')
    // Deployment kill switch: no outbound request while AI is off.
    if (!aiDeploymentEnabled()) return NextResponse.json({ models: [], available: false, disabled: true }, { headers: { 'Cache-Control': 'no-store' } })
    const { models, available } = await getOpenRouterCatalogue()
    return NextResponse.json({ models, available }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) { return toErrorResponse(error) }
}
