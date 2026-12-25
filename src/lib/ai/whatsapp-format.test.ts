import { describe, expect, it } from 'vitest'
import { dedupeRepeatedReply, toInstagramText, toWhatsAppText } from './whatsapp-format'

describe('dedupeRepeatedReply', () => {
  it('keeps one copy of an answer written twice', () => {
    expect(dedupeRepeatedReply('Hello! How can I assist you today? Hello! How can I assist you today?'))
      .toBe('Hello! How can I assist you today?')
    expect(dedupeRepeatedReply('We open at 9am.\n\nWe open at 9am.')).toBe('We open at 9am.')
  })

  it('leaves different or short repeated text alone', () => {
    expect(dedupeRepeatedReply('Yes. Yes.')).toBe('Yes. Yes.')
    expect(dedupeRepeatedReply('Hello there! How can I help you today?')).toBe('Hello there! How can I help you today?')
    expect(dedupeRepeatedReply('Our price is 500. Our price is 600.')).toBe('Our price is 500. Our price is 600.')
  })
})

describe('toWhatsAppText', () => {
  it('turns markdown bold, strike and italics into WhatsApp formatting', () => {
    expect(toWhatsAppText('Tell me more about **Matah** please')).toBe('Tell me more about *Matah* please')
    expect(toWhatsAppText('~~old~~ and __new__')).toBe('~old~ and _new_')
  })

  it('turns headings into a bold line and links into label and address', () => {
    expect(toWhatsAppText('## **Our hours**\nEvery day 9am to 9pm')).toBe('*Our hours*\nEvery day 9am to 9pm')
    expect(toWhatsAppText('Book [here](https://example.com/book).')).toBe('Book here: https://example.com/book.')
  })

  it('leaves WhatsApp text that is already right unchanged', () => {
    const text = 'Hi! *Dental check-up* is ₹500.\n- Mon to Sat\n- 9am to 9pm'
    expect(toWhatsAppText(text)).toBe(text)
  })

  it('collapses runs of blank lines', () => {
    expect(toWhatsAppText('One\n\n\n\nTwo')).toBe('One\n\nTwo')
  })
})

describe('toInstagramText', () => {
  it('strips bold, italic, strike and heading marks', () => {
    expect(toInstagramText('Tell me about **Matah** and __this__ not ~~that~~')).toBe('Tell me about Matah and this not that')
    expect(toInstagramText('## **Our hours**\nEvery day 9am to 9pm')).toBe('Our hours\nEvery day 9am to 9pm')
  })

  it('turns markdown links into label and address', () => {
    expect(toInstagramText('Book [here](https://example.com/book).')).toBe('Book here: https://example.com/book.')
  })

  it('collapses blank lines and keeps one copy of a repeated answer', () => {
    expect(toInstagramText('Hi there!\n\n\n\nHow can I help?')).toBe('Hi there!\n\nHow can I help?')
    expect(toInstagramText('We open at 9am.\n\nWe open at 9am.')).toBe('We open at 9am.')
  })

  it('leaves plain text, list dashes and single asterisks alone', () => {
    const text = 'Price is 5 * 100 = 500\n- Mon to Sat\n- 9am to 9pm'
    expect(toInstagramText(text)).toBe(text)
  })
})
