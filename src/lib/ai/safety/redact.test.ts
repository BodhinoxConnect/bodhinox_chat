import { describe, expect, it } from 'vitest'
import { ibanValid, luhnValid, redactForProvider, verhoeffValid } from './redact'

const r = (text: string) => redactForProvider(text)

describe('redactForProvider', () => {
  it('masks emails and strips URL query strings', () => {
    expect(r('Mail me at priya.s@example.co.in please').text).toBe('Mail me at [email] please')
    expect(r('See https://shop.example.com/pay?token=abc123&u=9 now').text).toBe('See https://shop.example.com/pay now')
  })

  it('masks phone numbers in E.164 and Indian mobile forms', () => {
    expect(r('Call +91 98765 43210 today').text).toBe('Call [phone] today')
    expect(r('my number is 9876543210').text).toBe('my number is [phone]')
    expect(r('or 98765-43210').text).toBe('or [phone]')
    expect(r('US +1 415 555 0134').text).toBe('US [phone]')
  })

  it('masks + numbers with parentheses and Indian mobiles in any grouping', () => {
    expect(r('call +1 (415) 555 0134 now').text).toBe('call [phone] now')
    expect(r('my mobile 9876 543 210').text).toBe('my mobile [phone]')
    expect(r('or 987 654 3210').text).toBe('or [phone]')
    expect(r('or 98765.43210 please').text).toBe('or [phone] please')
    // Business references keep their digits whatever the grouping.
    expect(r('order 9876 543 210 is late').text).toBe('order 9876 543 210 is late')
  })

  it('keeps order, booking, invoice and AWB numbers', () => {
    for (const text of ['order 9876543210 is late', 'Order #9876543210', 'booking no. 7012345678', 'invoice 8123456789', 'AWB 9123456780 not moving']) {
      const out = r(text)
      expect(out.text).toBe(text)
      expect(out.redacted).toBe(false)
    }
  })

  it('masks Luhn-valid card numbers only', () => {
    expect(r('card 4111 1111 1111 1111 exp 12/29').text).toBe('card [card] exp 12/29')
    expect(r('ref 4111 1111 1111 1112').text).toBe('ref 4111 1111 1111 1112')
  })

  it('masks Verhoeff-valid Aadhaar numbers, PAN and IBAN', () => {
    expect(verhoeffValid('234123412346')).toBe(true)
    expect(r('aadhaar 2341 2341 2346').text).toBe('aadhaar [id]')
    expect(r('aadhaar 2341 2341 2347').text).toBe('aadhaar 2341 2341 2347')
    expect(r('PAN ABCDE1234F').text).toBe('PAN [id]')
    expect(ibanValid('GB82 WEST 1234 5698 7654 32')).toBe(true)
    expect(r('IBAN GB82 WEST 1234 5698 7654 32').text).toBe('IBAN [id]')
  })

  it('masks UPI ids but not emails twice', () => {
    expect(r('pay to ravi.k@okaxis').text).toBe('pay to [upi]')
    expect(r('a@b.com and x@ybl').text).toBe('[email] and [upi]')
  })

  it('masks one-time codes near otp, code or pin', () => {
    expect(r('my OTP is 482913').text).toBe('my OTP is [code]')
    expect(r('482913 is your OTP').text).toContain('[code]')
    expect(r('pin: 4321').text).toBe('pin: [code]')
  })

  // The same text with every 0-9 written in another digit set.
  const inDigits = (zero: string) => (text: string) =>
    text.replace(/[0-9]/g, (d) => String.fromCharCode(zero.charCodeAt(0) + Number(d)))
  const devanagari = inDigits('०')
  const telugu = inDigits('౦')
  const DIGIT_SETS = {
    'Devanagari (hi, mr)': '०', 'Bengali (bn)': '০', 'Gujarati (gu)': '૦', 'Gurmukhi (pa)': '੦', 'Tamil (ta)': '௦',
    'Telugu (te)': '౦', 'Kannada (kn)': '೦', 'Malayalam (ml)': '൦', 'Arabic-Indic (ar)': '٠', 'Persian and Urdu': '۰',
    Odia: '୦', Thai: '๐', 'full-width': '０',
  }

  it('masks Hindi and Telugu numbers inside a sentence', () => {
    expect(r('मेरा नंबर ९८७६५४३२१० है').text).toBe('मेरा नंबर [phone] है')
    expect(r('नंबर९८७६५४३२१०है').text).toBe('नंबर[phone]है')
    expect(r('నా నంబర్ ౯౮౭౬౫౪౩౨౧౦ కి కాల్ చేయండి').text).toBe('నా నంబర్ [phone] కి కాల్ చేయండి')
    expect(r('कार्ड ४१११ ११११ ११११ ११११ है').text).toBe('कार्ड [card] है')
    expect(r('కార్డ్ ౪౧౧౧-౧౧౧౧-౧౧౧౧-౧౧౧౧').text).toBe('కార్డ్ [card]')
    expect(r('आधार २३४१ २३४१ २३४६').text).toBe('आधार [id]')
    expect(r('ఆధార్ ౨౩౪౧౨౩౪౧౨౩౪౬').text).toBe('ఆధార్ [id]')
    expect(r('मेरा OTP है ४८२९१३').text).toBe('मेरा OTP है [code]')
    expect(r('౪౮౨౯౧౩ is your OTP').text).toBe('[code] is your OTP')
  })

  it.each(Object.entries(DIGIT_SETS))('masks every kind of number in %s digits', (_name, zero) => {
    const n = inDigits(zero)
    for (const [text, masked] of [
      ['call +91 98765 43210 now', 'call [phone] now'], ['call +1 (415) 555 0134 now', 'call [phone] now'],
      ['or 98765-43210', 'or [phone]'], ['card 4111 1111 1111 1111', 'card [card]'], ['aadhaar 2341 2341 2346', 'aadhaar [id]'],
      ['PAN ABCDE1234F', 'PAN [id]'], ['IBAN GB82 WEST 1234 5698 7654 32', 'IBAN [id]'],
      ['my OTP is 482913', 'my OTP is [code]'], ['pay ravi99@okaxis', 'pay [upi]'], ['mail priya99@example.com', 'mail [email]'],
    ]) expect(r(n(text))).toEqual({ text: masked, redacted: true })
  })

  it('masks a number that mixes digit sets', () => {
    expect(r('+91 ९८७६५ 43210').text).toBe('[phone]')
    expect(r('98765౪౩౨౧౦').text).toBe('[phone]')
    expect(r('4111 ११११ ౧౧౧౧ 1111').text).toBe('[card]')
  })

  it('keeps references and failed checksums in every digit set, byte for byte', () => {
    for (const zero of Object.values(DIGIT_SETS)) {
      for (const text of ['order 9876543210 is late', 'Order #9876543210', 'booking no. 7012345678', 'invoice 8123456789',
        'AWB 9123456780 not moving', 'ref 4111 1111 1111 1112', 'aadhaar 2341 2341 2347', 'size 42, 3 pieces, ₹1,250.50'].map(inDigits(zero))) {
        expect(r(text)).toEqual({ text, redacted: false })
      }
    }
    const plain = 'कीमत ₹१,२५० है 😀 𝟗𝟖\u200d\r\n ౩ కావాలి'
    expect(r(plain)).toEqual({ text: plain, redacted: false })
  })

  it('leaves the text around a masked number as it was written', () => {
    expect(r('😀 ३ साड़ी, order ९८७६५४३२१०, फोन ९८७६५४३२१०, ౨ రోజులు').text)
      .toBe('😀 ३ साड़ी, order ९८७६५४३२१०, फोन [phone], ౨ రోజులు')
    expect(r('OTP for २ is ४८२९१३').text).toBe('OTP for २ is [code]')
    expect(r('४८२९१३ for २ otp').text).toBe('[code] for २ otp')
    expect(r('https://shop.example.com/p/१२?u=९ देखो').text).toBe('https://shop.example.com/p/१२ देखो')
  })

  it.each([
    ['मात्रा २ 4111 1111 1111 1111', 'मात्रा २ [card]'],
    ['कार्ड 4111 1111 1111 1111 १२/२७', 'कार्ड [card] १२/२७'],
    ['२०२४ 2341 2341 2346', '२०२४ [id]'],
    ['+91 98765 43210 २०२४', '[phone] २०२४'],
    ['+91 98765 43210\n२०२४', '[phone]\n२०२४'],
    ['+91 98765 43210. २०२४', '[phone]. २०२४'],
    ['+91 98765 43210\n२ किलो', '[phone]\n२ किलो'],
    ['9876543210२', '[phone]२'],
    ['ABCDE1234F२', '[id]२'],
    ['a@b.com२', '[email]२'],
  ])('masks a 0-9 number beside a number in other digits: %j', (text, masked) => {
    expect(r(text)).toEqual({ text: masked, redacted: true })
  })

  it.each([
    ['4111 1111 1111 1111 12/27', '[card] 12/27'],
    ['4111 1111 1111 1111 123', '[card] [code]'],
    ['4111 1111 1111 1111 1234', '[card] [code]'],
    ['4111 1111 1111 1111 12/27 123', '[card] 12/27 [code]'],
    ['4111-1111-1111-1111 12/2027, 123', '[card] 12/2027, [code]'],
    ['4111111111111111 12/27', '[card] 12/27'],
    ['3782 822463 10005 12/27 1234', '[card] 12/27 [code]'],
    ['378282246310005 1234', '[card] [code]'],
    ['2 4111 1111 1111 1111', '2 [card]'],
    ['12/27 4111 1111 1111 1111', '12/27 [card]'],
    ['4111 1111 1111 1111 9876 543 210', '[card] [phone]'],
  ])('masks a card with its expiry or security code in every digit set: %s', (text, masked) => {
    for (const zero of ['0', ...Object.values(DIGIT_SETS)]) expect(r(inDigits(zero)(text))).toEqual({ text: inDigits(zero)(masked), redacted: true })
  })

  it('keeps numbers around a card, and long numbers without a card in them', () => {
    expect(r('card 4111 1111 1111 1111, 1250.50 paid').text).toBe('card [card], 1250.50 paid')
    expect(r('4111 1111 1111 1111\n123 MG Road').text).toBe('[card]\n123 MG Road')
    for (const text of ['4111 1111 1111 1112 12/27', '4111 1111 1111 1112 123', 'AWB 4111111111111111 12', 'order no. 4111 1111 1111 1111 12',
      '41111 11111 11111 1 12']) {
      expect(r(text)).toEqual({ text, redacted: false })
    }
  })

  it('reads long digit text without stalling', () => {
    const started = performance.now()
    for (const text of [devanagari('9').repeat(20_000), telugu('98 ').repeat(7_000), devanagari('4111-').repeat(4_000), `otp ${telugu('12 ').repeat(7_000)}`]) r(text)
    expect(performance.now() - started).toBeLessThan(20_000)
  }, 30_000)

  it('reports whether anything was masked', () => {
    expect(r('hello, what are your prices?')).toEqual({ text: 'hello, what are your prices?', redacted: false })
    expect(r('x@y.com').redacted).toBe(true)
  })

  it('validates checksums', () => {
    expect(luhnValid('4111111111111111')).toBe(true)
    expect(luhnValid('4111111111111112')).toBe(false)
    expect(ibanValid('GB82WEST12345698765433')).toBe(false)
  })
})
