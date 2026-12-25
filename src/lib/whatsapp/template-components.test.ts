import { describe, expect, it } from 'vitest';
import { buildMetaTemplatePayload } from './template-components';
import type { TemplatePayload } from './template-validators';

const base: TemplatePayload = {
  name: 'order_confirmation',
  category: 'Utility',
  language: 'en_US',
  body_text: 'Your order is on its way.',
};

describe('buildMetaTemplatePayload', () => {
  it('upcases category and produces minimal components (body only)', () => {
    const payload = buildMetaTemplatePayload(base);
    expect(payload).toEqual({
      name: 'order_confirmation',
      category: 'UTILITY',
      language: 'en_US',
      components: [
        { type: 'BODY', text: 'Your order is on its way.' },
      ],
    });
  });

  it('includes body_text example as a 2D array (Meta spec)', () => {
    const payload = buildMetaTemplatePayload({
      ...base,
      body_text: 'Hi {{1}}, order {{2}}.',
      sample_values: { body: ['John', 'ORD-42'] },
    });
    const body = payload.components.find((c) => c.type === 'BODY');
    expect(body?.example?.body_text).toEqual([['John', 'ORD-42']]);
  });

  it('emits TEXT header in canonical first position', () => {
    const payload = buildMetaTemplatePayload({
      ...base,
      header_type: 'text',
      header_content: 'Hello {{1}}',
      sample_values: { header: ['Sara'] },
    });
    expect(payload.components[0]).toEqual({
      type: 'HEADER',
      format: 'TEXT',
      text: 'Hello {{1}}',
      example: { header_text: ['Sara'] },
    });
  });

  it('uses header_url for media headers when no handle is set', () => {
    const payload = buildMetaTemplatePayload({
      ...base,
      header_type: 'image',
      header_media_url: 'https://example.com/img.jpg',
    });
    expect(payload.components[0]).toEqual({
      type: 'HEADER',
      format: 'IMAGE',
      example: { header_url: ['https://example.com/img.jpg'] },
    });
  });

  it('prefers header_handle over header_media_url', () => {
    const payload = buildMetaTemplatePayload({
      ...base,
      header_type: 'video',
      header_handle: '4::aW1...',
      header_media_url: 'https://example.com/v.mp4',
    });
    expect(payload.components[0]).toEqual({
      type: 'HEADER',
      format: 'VIDEO',
      example: { header_handle: ['4::aW1...'] },
    });
  });

  it('emits footer when present, skips when empty', () => {
    const withFooter = buildMetaTemplatePayload({
      ...base,
      footer_text: 'Reply STOP to opt out',
    });
    expect(
      withFooter.components.some(
        (c) => c.type === 'FOOTER' && c.text === 'Reply STOP to opt out',
      ),
    ).toBe(true);

    const withoutFooter = buildMetaTemplatePayload({ ...base, footer_text: '' });
    expect(withoutFooter.components.some((c) => c.type === 'FOOTER')).toBe(false);
  });

  it('emits the buttons component with correct per-type fields', () => {
    const payload = buildMetaTemplatePayload({
      ...base,
      buttons: [
        { type: 'QUICK_REPLY', text: 'Yes' },
        { type: 'URL', text: 'Track', url: 'https://x/{{1}}', example: 'abc' },
        { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+15551234567' },
        { type: 'COPY_CODE', text: 'Copy', example: 'SUMMER20' },
      ],
    });
    const buttons = payload.components.find((c) => c.type === 'BUTTONS');
    expect(buttons?.buttons).toEqual([
      { type: 'QUICK_REPLY', text: 'Yes' },
      { type: 'URL', text: 'Track', url: 'https://x/{{1}}', example: ['abc'] },
      { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+15551234567' },
      { type: 'COPY_CODE', text: 'Copy', example: ['SUMMER20'] },
    ]);
  });

  it('orders components HEADER → BODY → FOOTER → BUTTONS', () => {
    const payload = buildMetaTemplatePayload({
      ...base,
      header_type: 'text',
      header_content: 'Hi',
      footer_text: 'Footer',
      buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }],
    });
    expect(payload.components.map((c) => c.type)).toEqual([
      'HEADER',
      'BODY',
      'FOOTER',
      'BUTTONS',
    ]);
  });
});

describe('buildMetaTemplatePayload delivery time limit', () => {
  it('names it only when the payload has a number', () => {
    expect(buildMetaTemplatePayload({ ...base, message_send_ttl_seconds: 300 }).message_send_ttl_seconds).toBe(300);
    for (const ttl of [undefined, null])
      expect(buildMetaTemplatePayload({ ...base, message_send_ttl_seconds: ttl })).not.toHaveProperty('message_send_ttl_seconds');
  });
});

it('builds a WhatsApp call button with the lowercase type Meta expects (left-a)', () => {
  const payload = buildMetaTemplatePayload({ ...base, buttons: [{ type: 'VOICE_CALL', text: 'Call now' }] });
  expect(payload.components.find((c) => c.type === 'BUTTONS')?.buttons).toEqual([{ type: 'voice_call', text: 'Call now' }]);
});

describe('login code button (v3.1-d)', () => {
  const button = (auth_options: TemplatePayload['auth_options']) => {
    const payload = buildMetaTemplatePayload({ ...base, category: 'Authentication', body_text: '', template_kind: 'authentication', auth_options });
    return (payload.components as { type: string; buttons?: unknown[] }[]).find((c) => c.type === 'BUTTONS')?.buttons?.[0];
  };
  const app = { package_name: 'com.example.app', signature_hash: 'K8a/AINcGX7' };

  it('names the Android apps on a one-tap code, and only their two fields', () => {
    expect(button({ otp_type: 'ONE_TAP', button_text: 'Copy', autofill_text: 'Autofill', supported_apps: [{ ...app, extra: 1 } as never] }))
      .toEqual({ type: 'OTP', otp_type: 'ONE_TAP', text: 'Copy', autofill_text: 'Autofill', supported_apps: [app] });
    expect(button({ otp_type: 'ONE_TAP', supported_apps: [app] })).toEqual({ type: 'OTP', otp_type: 'ONE_TAP', supported_apps: [app] });
  });

  it('leaves a copy code exactly as it was', () => {
    expect(JSON.stringify(button({ otp_type: 'COPY_CODE' }))).toBe('{"type":"OTP","otp_type":"COPY_CODE"}');
    expect(JSON.stringify(button({ otp_type: 'COPY_CODE', button_text: 'Copy' }))).toBe('{"type":"OTP","otp_type":"COPY_CODE","text":"Copy"}');
  });
});
