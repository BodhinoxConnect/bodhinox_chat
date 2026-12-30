import { describe, expect, it } from 'vitest'
import { normalizeCollectedInput, validateCollectedInput } from './input-validation'
describe('flow input validation', () => {
  it('refuses invalid email and phone without discarding valid input', async () => {
    expect(await validateCollectedInput('broken', { validation: 'email' })).toBe(false)
    expect(await validateCollectedInput('person@example.com', { validation: 'email' })).toBe(true)
    expect(await validateCollectedInput('+919876543210', { validation: 'phone' })).toBe(true)
    expect(await validateCollectedInput('call me tomorrow', { validation: 'phone' })).toBe(false)
  })
  it('checks the complete input and rejects malformed patterns', async () => {
    expect(await validateCollectedInput('1234', { validation: 'regex', regex: '[0-9]{4}' })).toBe(true)
    expect(await validateCollectedInput('x1234x', { validation: 'regex', regex: '[0-9]{4}' })).toBe(false)
    expect(await validateCollectedInput('anything', { validation: 'regex', regex: '[' })).toBe(false)
  })
  it.each([
    ['17:30', '17:30'], ['5:30 pm', '17:30'], ['5pm', '17:00'], ['5.30 PM', '17:30'], [' 5:30PM ', '17:30'], ['5 p.m.', '17:00'], ['9.05', '09:05'],
    // Without am or pm it is the 24-hour clock, so the morning.
    ['5:30', '05:30'], ['5:30 am', '05:30'], ['0:15', '00:15'],
    ['12 pm', '12:00'], ['12:30 pm', '12:30'], ['12am', '00:00'], ['12:05 am', '00:05'], ['23:59', '23:59'],
    ['5', null], ['25:00', null], ['24:00', null], ['17:60', null], ['13 pm', null], ['0 am', null], ['17:30 pm', null], ['5:3', null], ['5:300', null],
    ['at 5pm', null], ['5pm please', null], ['5:30:10', null], ['-5:30', null], ['tomorrow', null],
  ])('reads the time %j as %j', async (typed, stored) => {
    expect(await normalizeCollectedInput(typed, { validation: 'time' })).toBe(stored)
  })
  it.each([
    ['https://example.com/a?b=c#d', 'https://example.com/a?b=c#d'], ['http://example.com', 'http://example.com'], ['HTTPS://Example.com/X', 'HTTPS://Example.com/X'],
    ['example.com/x', 'https://example.com/x'], ['  www.example.co.in  ', 'https://www.example.co.in'], ['example.com:8443/x', 'https://example.com:8443/x'],
    ['https://instagram.com/@shop', 'https://instagram.com/@shop'], ['उदाहरण.भारत/दुकान', 'https://उदाहरण.भारत/दुकान'], ['https://xn--p1b6ci4b4b3a.xn--h2brj9c', 'https://xn--p1b6ci4b4b3a.xn--h2brj9c'],
  ])('takes the link %j as %j', async (typed, stored) => {
    expect(await normalizeCollectedInput(typed, { validation: 'url' })).toBe(stored)
  })
  it.each([
    'javascript:alert(1)', 'JavaScript://example.com/%0aalert(1)', 'data:text/html,x', 'ftp://example.com/x', 'mailto:a@example.com', 'tel:12345', 'file:///etc/passwd',
    'https://user:pass@example.com', 'https://user@example.com', 'https://example.com@evil.example', 'a@example.com',
    'localhost', 'http://localhost:3000', 'https://app.localhost', 'localhost.localdomain', 'https://127\u30020\u30020\u30021', 'https://example.com\uff20evil.example', 'https://%6cocalhost', 'https://intranet/x', 'https://printer.local', 'https://db.internal', 'https://db.internal./x',
    'https://127.0.0.1/x', '127.1', '10.0.0.5', 'https://2130706433', 'https://0x7f.1', 'https://[::1]/', 'https://169.254.169.254/latest',
    'https:///example.com', '//example.com', '\\\\example.com', 'https:example.com', 'https://', 'https://a..com', 'example', 'hello there', 'https://example.com/a b',
    'https://exam\nple.com', 'https://example.com/\u202egnp.exe', `https://example.com/${'x'.repeat(2048)}`,
  ])('refuses the link %j', async (typed) => {
    expect(await normalizeCollectedInput(typed, { validation: 'url' })).toBeNull()
  })
  it('takes a link of 2,048 characters, the added https:// included', async () => {
    const longest = `example.com/${'x'.repeat(2048 - 'https://example.com/'.length)}`
    expect(await normalizeCollectedInput(longest, { validation: 'url' })).toHaveLength(2048)
    expect(await normalizeCollectedInput(`${longest}x`, { validation: 'url' })).toBeNull()
  })
  it('bounds pathological regular expression execution', async () => {
    expect(await validateCollectedInput('a'.repeat(2000) + '!', { validation: 'regex', regex: '(a+)+' })).toBe(false)
  })
})
