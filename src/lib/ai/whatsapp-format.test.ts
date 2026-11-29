import { describe, expect, it } from 'vitest'
import { dedupeRepeatedReply, toWhatsAppText } from './whatsapp-format'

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
