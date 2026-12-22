// ============================================================
// The pure part of "change my shop with plain words": the model's operations, checked one by one and applied to the open page.
// All or nothing: one operation that does not fit refuses the whole answer. Words and choices of a section go through the section
// writer's fitting (pictures, links, products and customers' words stay the owner's), everything through parseSection and the theme
// parser. Nothing is saved here.
// ============================================================

import {
  BLOCK_DESIGN_GROUPS, fieldsOf, isSectionType, parseSection, SECTION_SPECS, SHOP_CONTENT_LIMITS, withoutPlace, type ShopField, type ShopSection,
} from '@/lib/commerce/shop-sections'
import {
  contrastRatio, parseThemeSettings, resolveTheme, SHOP_COLOR_KEYS, SHOP_LAYOUT_OPTIONS, SHOP_STYLE_OPTIONS, type ShopColors, type ShopTemplateId,
} from '@/lib/commerce/shop-templates'
import { extractJsonObject, type ParseResult } from './flow-generator'
import { fitSection } from './section-writer'
import { BUILT_SECTIONS, REWRITTEN_SECTIONS } from './section-writer-limits'
import { MAX_SHOP_CHANGES, type ShopChange, type ShopProposal, type ThemeChoices } from './shop-changer-limits'

export interface ChangePage {
  template: ShopTemplateId
  theme: ThemeChoices
  sections: ShopSection[]
  /** The product page, a list, the cart...: sections stand over or under its main part, and it holds fewer of them. */
  hasMain: boolean
}

export const pageLimit = (hasMain: boolean): number => (hasMain ? SHOP_CONTENT_LIMITS.pageSections : SHOP_CONTENT_LIMITS.sections)

/** The same fields the section writer fills (section-writer.ts): words, choices and a block's column, never its owner's look. */
const OWNERS: ReadonlySet<string> = new Set([...BLOCK_DESIGN_GROUPS.paint, ...BLOCK_DESIGN_GROUPS.effects, 'px', 'phonePx', 'font', 'weight', 'spacing', 'leading', 'letterCase', 'breaks', 'press'])
export const writable = (f: ShopField) => !OWNERS.has(f.key) && (f.kind === 'line' || f.kind === 'text' || f.kind === 'choice' || (f.kind === 'number' && f.key === 'col'))
/** Blocks holding a customer's words, or the owner's own arrangement. */
const LEFT_ALONE: ReadonlySet<unknown> = new Set(['quote', 'group'])

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

class Refused extends Error {}
function refuse(message: string): never { throw new Refused(message) }

/** Every value belongs to a field that may be written, and is one the field takes as it is. */
function checkValues(fields: ShopField[], values: Record<string, unknown>, where: string): void {
  for (const [key, value] of Object.entries(values)) {
    const field = fields.find((f) => f.key === key)
    if (!field || !writable(field)) refuse(`${where}: "${key}" is not a field you may change.`)
    const fits = field.kind === 'choice' ? typeof value === 'string' && field.options.includes(value)
      : field.kind === 'number' ? Number.isInteger(value) && (value as number) >= field.min && (value as number) <= field.max
        : (field.kind === 'line' || field.kind === 'text') && typeof value === 'string' && !!value.trim() && value.length <= field.max
    if (!fits) refuse(`${where}: "${key}" has a value it does not take.`)
  }
}

const object = (value: unknown, where: string): Record<string, unknown> => (value === undefined ? {} : isObject(value) ? value : refuse(`${where} must be an object.`))
const list = (value: unknown, where: string): unknown[] => (value === undefined ? [] : Array.isArray(value) ? value : refuse(`${where} must be a list.`))

/** A section with new words and choices; `raw.items` name their block by `at`, and one past the last adds a block. */
function edit(section: ShopSection, raw: Record<string, unknown>): { section: ShopSection; fields: string[] } {
  if (!REWRITTEN_SECTIONS.includes(section.type)) refuse(`The words and settings of a ${section.type} section cannot be changed.`)
  const spec = SECTION_SPECS[section.type]
  const settings = object(raw.settings, 'settings')
  checkValues(spec.fields, settings, section.type)
  const fields = new Set(Object.keys(settings))
  const items: Record<string, unknown>[] = section.items.map(() => ({}))
  for (const entry of list(raw.items, 'items')) {
    const { at, ...values } = object(entry, 'items')
    if (!spec.items || !Number.isInteger(at) || (at as number) < 0 || (at as number) > items.length || (at as number) >= spec.items.max) refuse(`${section.type}: "at" names no block.`)
    const index = at as number
    const mine = section.items[index]
    if (spec.items.kinds) {
      const kind = mine ? mine.kind : values.kind
      if (LEFT_ALONE.has(kind) || typeof kind !== 'string' || !Object.hasOwn(spec.items.kinds, kind)) refuse(`${section.type}: that block cannot be changed.`)
      // An existing block keeps its kind and column.
      // An answer may say them back as they are.
      if (mine) for (const key of ['kind', 'col']) if (values[key] === (mine[key] ?? (key === 'col' ? 1 : undefined))) delete values[key]
      const own = fieldsOf(spec.items, mine ?? values)
      checkValues(mine ? own.filter((f) => f.key !== 'kind' && f.key !== 'col') : own, values, section.type)
    } else checkValues(spec.items.fields, values, section.type)
    if (Object.keys(items[index] ?? {}).length) refuse(`${section.type}: "at" ${index} is used twice.`)
    items[index] = values
    Object.keys(values).filter((key) => key !== 'kind').forEach((key) => fields.add(key))
  }
  const next = fitSection({ settings, items }, section) ?? refuse(`${section.type}: nothing usable to change.`)
  return { section: next, fields: [...fields] }
}

function build(raw: Record<string, unknown>): ShopSection {
  const { type } = raw
  if (!isSectionType(type) || !BUILT_SECTIONS.includes(type)) refuse('That type of section cannot be added.')
  const spec = SECTION_SPECS[type]
  const settings = object(raw.settings, 'settings')
  checkValues(spec.fields, settings, type)
  const items = list(raw.items, 'items').map((entry) => {
    const values = object(entry, 'items')
    if (!spec.items) refuse(`${type} has no items.`)
    if (spec.items.kinds && (LEFT_ALONE.has(values.kind) || typeof values.kind !== 'string' || !Object.hasOwn(spec.items.kinds, values.kind))) refuse(`${type}: that kind of block cannot be added.`)
    checkValues(fieldsOf(spec.items, values), values, type)
    return values
  })
  if (spec.items && items.length > spec.items.max) refuse(`${type}: too many items.`)
  return fitSection({ type, settings, items }, null) ?? refuse(`A new ${type} section needs words.`)
}

/** `section` after the one named; null is the very top, "main" just under the main part. */
function place(sections: ShopSection[], section: ShopSection, after: unknown, hasMain: boolean): ShopSection[] {
  const next = [...sections]
  const over = () => next.filter((s) => s.above).length
  let at = 0, above = hasMain
  if (hasMain && after === 'main') { at = over(); above = false }
  else if (after !== null) {
    const i = next.findIndex((s) => s.id === after)
    if (i < 0) refuse('"after" names no section.')
    at = i + 1
    above = hasMain && !!next[i].above
  }
  next.splice(at, 0, above ? { ...section, above: true } : withoutPlace(section))
  return next
}

const KEYS: Record<string, readonly string[]> = {
  edit: ['id', 'settings', 'items'], add: ['type', 'after', 'settings', 'items'], remove: ['id'], move: ['id', 'after'],
  hide: ['id'], show: ['id'], color: ['name', 'value'], look: ['name', 'value'],
}
const LOOKS: Record<'layout' | 'style', Record<string, readonly (string | number)[]>> = { layout: SHOP_LAYOUT_OPTIONS, style: SHOP_STYLE_OPTIONS }

/** The page with every operation applied, or a throw that says which one does not fit. */
function apply(page: ChangePage, operations: unknown[]): ShopProposal {
  let sections = page.sections
  const theme: ThemeChoices = { colors: { ...page.theme.colors }, layout: { ...page.theme.layout }, style: { ...page.theme.style } }
  const changes: ShopChange[] = []
  let added = 0
  const named = (s: ShopSection) => ({ type: s.type, ...(s.name && { name: s.name }) })
  for (const raw of operations) {
    if (!isObject(raw) || typeof raw.op !== 'string' || !Object.hasOwn(KEYS, raw.op)) refuse('Unknown operation.')
    const extra = Object.keys(raw).find((key) => key !== 'op' && !KEYS[raw.op as string].includes(key))
    if (extra) refuse(`${raw.op} takes no "${extra}".`)
    const found = () => sections.find((s) => s.id === raw.id) ?? refuse('"id" names no section.')
    switch (raw.op) {
      case 'edit': {
        const { section, fields } = edit(found(), raw)
        sections = sections.map((s) => (s.id === section.id ? section : s))
        changes.push({ op: 'edit', ...named(section), fields })
        break
      }
      case 'add': {
        const section = { ...build(raw), id: `new${++added}` }
        sections = place(sections, section, raw.after ?? null, page.hasMain)
        changes.push({ op: 'add', ...named(section) })
        break
      }
      case 'remove': {
        const section = found()
        sections = sections.filter((s) => s !== section)
        changes.push({ op: 'remove', ...named(section) })
        break
      }
      case 'move': {
        const section = found()
        if (raw.after === section.id) refuse('A section cannot go after itself.')
        sections = place(sections.filter((s) => s !== section), section, raw.after ?? null, page.hasMain)
        changes.push({ op: 'move', ...named(section) })
        break
      }
      case 'hide':
      case 'show': {
        const section = found()
        sections = sections.map((s) => (s === section ? { ...s, hidden: raw.op === 'hide' } : s))
        changes.push({ op: raw.op as 'hide' | 'show', ...named(section) })
        break
      }
      case 'color': {
        const name = SHOP_COLOR_KEYS.find((key) => key === raw.name) ?? refuse('Unknown color name.')
        if (typeof raw.value !== 'string' || !/^#[0-9a-f]{6}$/i.test(raw.value)) refuse('A color is "#rrggbb".')
        theme.colors = { ...theme.colors, [name]: raw.value.toLowerCase() }
        changes.push({ op: 'color', name: name as keyof ShopColors })
        break
      }
      case 'look': {
        const name = typeof raw.name === 'string' ? raw.name : ''
        const part = (['layout', 'style'] as const).find((key) => Object.hasOwn(LOOKS[key], name)) ?? refuse('Unknown look setting.')
        if (!LOOKS[part][name].includes(raw.value as string)) refuse(`"${name}" has no such choice.`)
        Object.assign(theme[part]!, { [name]: raw.value })
        changes.push({ op: 'look', name })
        break
      }
    }
  }
  if (sections.length > pageLimit(page.hasMain)) refuse(`A page holds at most ${pageLimit(page.hasMain)} sections.`)
  // As the draft is checked when it is saved.
  const lists = sections.flatMap((s) => (s.type === 'blocks' ? s.items : [])).filter((item) => item.kind === 'products' || item.kind === 'reviews').length
  if (lists > SHOP_CONTENT_LIMITS.productBlocks) refuse(`A page holds at most ${SHOP_CONTENT_LIMITS.productBlocks} blocks with products or reviews.`)
  // Words stay readable on the page.
  const readable = (choices: ThemeChoices) => { const { colors } = resolveTheme(page.template, parseThemeSettings(choices)); return contrastRatio(colors.text, colors.background) }
  if (changes.some((c) => c.op === 'color') && readable(theme) < Math.min(3, readable(page.theme))) refuse('The text color would be hard to read on the background.')
  const { colors, layout, style } = parseThemeSettings(theme)
  const next = { sections: sections.map((s) => parseSection(s, 'section')), theme: { colors, layout, style } }
  if (JSON.stringify(next) === JSON.stringify({ sections: page.sections.map((s) => parseSection(s, 'section')), theme: { colors: page.theme.colors, layout: page.theme.layout, style: page.theme.style } }))
    refuse('Nothing would change.')
  return { ...next, changes }
}

const WEB = /https?:\/\/[^\s)"']+|\bwww\.[^\s)"']+|\]\([^)]*\)/gi
/** Amounts of money and discounts, in figures. */
const PRICE = /(?:[₹$€£¥]|\bRs\.?|\bINR)\s?\d[\d,.]*|\d[\d,.]*\s?(?:%|[₹$€£¥]|rupees\b|percent\b|off\b)/gi

/** Every string inside a value. */
const strings = (value: unknown): string[] =>
  (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [])

const wordsIn = (fields: ShopField[], values: Record<string, unknown>): string[] =>
  fields.flatMap((f) => (f.kind === 'line' || f.kind === 'text' ? strings(values[f.key]) : []))

/** A price or a web address the owner did not give: in the new words, but not in the request or the page's words. */
function invented(written: unknown, given: string): boolean {
  const figures = new Set(given.match(/\d+/g) ?? [])
  return strings(written).some((text) => (text.match(WEB) ?? []).some((link) => !given.includes(link))
    || (text.match(PRICE) ?? []).some((price) => (price.match(/\d+/g) ?? []).some((figure) => !figures.has(figure))))
}

export function parseShopChanges(raw: string, page: ChangePage, idea: string): ParseResult<ShopProposal> {
  const answer = extractJsonObject(raw)
  const operations = isObject(answer) && Array.isArray(answer.changes) ? answer.changes : null
  const fail = (message: string) => ({ value: null, errors: [message] })
  if (!operations?.length || operations.length > MAX_SHOP_CHANGES) return fail(`Reply with one JSON object whose "changes" holds 1 to ${MAX_SHOP_CHANGES} operations.`)
  // Only the written values are checked, not ids, colors or the field names.
  const words = operations.map((op) => (isObject(op) && (op.op === 'edit' || op.op === 'add') ? [op.settings, op.items] : null))
  // Only the page's own words count: the digits of its ids, dates and links are not figures the owner gave.
  const theirs = page.sections.flatMap((s) => [
    ...wordsIn(SECTION_SPECS[s.type].fields, s.settings), ...s.items.flatMap((item) => wordsIn(fieldsOf(SECTION_SPECS[s.type].items, item), item)),
  ])
  if (invented(words, [idea, ...theirs].join('\n'))) return fail('Do not write a price, discount or web address the request and the page do not have.')
  try {
    return { value: apply(page, operations), errors: [] }
  } catch (error) {
    return fail(error instanceof Refused ? error.message : 'A value does not fit its field.')
  }
}
