import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '../../../messages/en.json'
import es from '../../../messages/es.json'
import ko from '../../../messages/ko.json'
import pt from '../../../messages/pt.json'
import { keptRoute, rememberedRoutes } from '@/components/flows/forms/template-routes'
import { matchReplyId } from './engine/helpers'
import { decideFallback, resolveFallbackPolicy } from './fallback'
import { flowTemplateChannels, getFlowTemplate, listFlowTemplates, SHOPIFY_TEMPLATE_SLUGS } from './templates'
import type { SendTemplateNodeConfig } from './types'
import { validateFlowForActivation } from './validate'

const SLUGS = [...SHOPIFY_TEMPLATE_SLUGS]
const on = () => {
  vi.stubEnv('SHOPIFY_STARTER_FLOWS_ENABLED', 'true')
  vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED', 'true')
}
type Nodes = Parameters<typeof validateFlowForActivation>[1]
const check = (slug: string, step: Partial<SendTemplateNodeConfig> = {}, shopifyMessages?: string[]) => {
  const template = getFlowTemplate(slug)!
  const nodes = template.nodes.map((n) => (n.node_key === 'order_template' ? { ...n, config: { ...n.config, ...step } } : n)) as Nodes
  return validateFlowForActivation({ name: template.name, trigger_type: template.trigger_type, trigger_config: template.trigger_config as Record<string, unknown>,
    entry_node_id: template.entry_node_id, channel_scope: 'whatsapp' }, nodes, { shopifyMessages })
}
const starter = (slug = SLUGS[0]) => getFlowTemplate(slug)!.nodes.find((n) => n.node_key === 'order_template')!.config as SendTemplateNodeConfig
/** The step after the author picked a template with these quick replies, as the form writes it. */
const picked = (texts: string[], from = 0): SendTemplateNodeConfig => ({ template_name: 'order_update', buttons: texts.map((title, i) => ({
  index: from + i, reply_id: `tpl_${from + i + 1}`, title, next_node_key: keptRoute(starter(), { index: from + i, text: title }, texts) })) })
const tap = (cfg: SendTemplateNodeConfig, reply: string) => matchReplyId({ node_type: 'send_template', config: cfg as unknown as Record<string, unknown> } as never, reply)

describe('Shopify order starters (329 a)', () => {
  beforeEach(on)
  afterEach(() => vi.unstubAllEnvs())

  it.each(['SHOPIFY_STARTER_FLOWS_ENABLED', 'EXTERNAL_ORDERS_ENABLED', 'NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED'])('are listed and cloned only while %s is on too', (name) => {
    expect(listFlowTemplates().map((t) => t.slug)).toEqual(expect.arrayContaining(SLUGS))
    vi.stubEnv(name, '')
    expect(listFlowTemplates().filter((t) => SHOPIFY_TEMPLATE_SLUGS.has(t.slug))).toEqual([])
    for (const slug of SLUGS) expect(getFlowTemplate(slug)).toBeNull()
  })

  it('listen to Shopify only, on WhatsApp', () => {
    expect(SLUGS.map((slug) => [getFlowTemplate(slug)!.trigger_type, getFlowTemplate(slug)!.trigger_config])).toEqual([
      ['order_created', { source: 'shopify' }], ['order_paid', { source: 'shopify' }], ['order_shipped', { source: 'shopify' }]])
    for (const slug of SLUGS) expect(flowTemplateChannels(getFlowTemplate(slug)!)).toEqual(['whatsapp'])
  })

  it.each(SLUGS)('%s cannot go live without a template, and says so; with one it can', (slug) => {
    const errors = check(slug).filter((i) => i.severity === 'error')
    expect(errors).toEqual([expect.objectContaining({ node_key: 'order_template', field: 'template_name', message: 'Choose a template.' })])
    expect(check(slug, { template_name: 'order_update' })).toEqual([])
  })

  it('sends nothing but the template without a tap', () => {
    for (const slug of SLUGS) {
      const cfg = starter(slug) as unknown as Record<string, unknown>
      for (const port of ['next_node_key', 'after_timeout', 'timeout_minutes', 'failed_next']) expect(cfg[port]).toBeUndefined()
      // A template without buttons is sent and the flow ends; it can still go live.
      expect(check(slug, { template_name: 'order_update', buttons: [] }).filter((i) => i.severity === 'error')).toEqual([])
    }
  })

  it("routes the picked template's own buttons by their text, in any order and after a link button", () => {
    const usual = picked(['Where is my order', 'Talk to us'])
    expect([tap(usual, 'tpl_1'), tap(usual, 'tpl_2')]).toEqual(['order_info', 'agent'])
    const swapped = picked(['talk to us ', 'Where is my order'], 1)
    expect([tap(swapped, 'tpl_2'), tap(swapped, 'tpl_3')]).toEqual(['agent', 'order_info'])
    // Meta echoes the button's text when it sends no payload.
    expect(tap(swapped, 'Where is my order')).toBe('order_info')
  })

  it('never gives a button with another text the answer of a starter button; the steps left over get a warning', () => {
    const other = picked(['Shop now', 'Talk to us'])
    expect(other.buttons!.map((b) => b.next_node_key)).toEqual(['', 'agent'])
    expect(check(SLUGS[0], other)).toEqual([expect.objectContaining({ severity: 'warning', node_key: 'order_info' })])
    // Between two picked templates the position still counts, as before.
    expect(keptRoute({ template_name: 'a', buttons: other.buttons }, { index: 1, text: 'Help' }, ['Shop now', 'Help'])).toBe('agent')
  })

  it('gives the route at the same place only when its old button is gone, and copes with equal and missing texts', () => {
    const old = (...b: [string | undefined, string][]) => ({ template_name: 'a', buttons: b.map(([title, next_node_key], index) => ({ index, reply_id: `tpl_${index + 1}`, title: title as string, next_node_key })) })
    const routes = (cfg: ReturnType<typeof old>, ...texts: string[]) => texts.map((text, index) => keptRoute(cfg, { index, text }, texts))
    // "Track" moved to the second place: "Help" must not get its route too.
    expect(routes(old(['Track', 'track'], ['Talk', 'talk']), 'Help', 'Track')).toEqual(['', 'track'])
    expect(routes(old(['Yes', 'first'], ['Yes', 'second']), 'Yes', 'Yes')).toEqual(['first', 'second'])
    expect(routes(old([undefined, 'first'], ['Talk', 'talk']), 'Help', 'Talk')).toEqual(['first', 'talk'])
  })

  it('finds the starter routes again after a wrong template was picked first', () => {
    const keys = ['order_info', 'agent'], right = ['Talk to us', 'Where is my order']
    const first = rememberedRoutes(starter().buttons!, [], keys)
    for (const wrong of [picked(['Shop now', 'Our offers']), { template_name: 'no_buttons', buttons: [] }]) {
      const seen = rememberedRoutes(wrong.buttons!, first, keys)
      expect(right.map((text, index) => keptRoute(wrong, { index, text }, right, seen))).toEqual(['agent', 'order_info'])
      // A step deleted meanwhile is no route.
      expect(right.map((text, index) => keptRoute(wrong, { index, text }, right, rememberedRoutes(wrong.buttons!, first, ['agent'])))).toEqual(['agent', ''])
    }
  })

  it('leave what the buyer types to the rules and the AI', () => {
    for (const slug of SLUGS) expect(decideFallback({ policy: resolveFallbackPolicy(getFlowTemplate(slug)!.fallback_policy), reprompt_count: 9 })).toEqual({ type: 'ignore' })
  })

  it('warns while the Shopify message in Settings sends for the same event, and only then', () => {
    const live = { template_name: 'order_update' }
    for (const [slug, event] of [['shopify_order_created', 'order_created'], ['shopify_order_paid', 'order_paid'], ['shopify_order_shipped', 'order_fulfilled']]) {
      expect(check(slug, live, [event])).toEqual([expect.objectContaining({ severity: 'warning', field: 'trigger_config.source', message: en.Validation.flows.shopifyMessageAlsoOn })])
      expect(check(slug, live, ['order_created', 'order_paid', 'order_fulfilled'].filter((e) => e !== event))).toEqual([])
    }
  })

  it('has its copy, with button texts WhatsApp accepts, in every language the starters have', () => {
    for (const messages of [en, es, ko, pt]) for (const slug of SLUGS) {
      const copy = messages.StarterFlows.whatsapp5.templates[slug as 'shopify_order_paid']
      expect(Object.keys(copy)).toEqual(Object.keys(en.StarterFlows.whatsapp5.templates.shopify_order_paid))
      expect(Math.max(copy.trackButton.length, copy.humanButton.length)).toBeLessThanOrEqual(25)
      expect(copy.orderInfo).toContain('{order}')
    }
  })
})
